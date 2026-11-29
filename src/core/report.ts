// Time report (D48): model (daily rows and bars per day or week), chart SVG, webview
// HTML and CSV. No `vscode` (D26): src/reportPanel.ts only shows the HTML
// and forwards the messages.
//
// Hours are stored as whole hundredths (`82.43 h` = 8243): each day is rounded once
// and everything else (weeks, totals, `h:mm`) adds up those values, so the CSV adds up when summed.

import { S } from './strings';
import { addDays, daysBetween, dayStartMs, DayTime } from './timeTracking';

/** Milliseconds in a hundredth of an hour. */
const CENTI_MS = 36_000;

export const toCenti = (ms: number): number => Math.round(ms / CENTI_MS);

/** `8243` → `82.43`. */
export const formatCenti = (c: number): string => (c / 100).toFixed(2);

/** `8243` (82.43 h) → `82:26`. */
export function formatCentiHM(c: number): string {
  const minutes = Math.round((c * 60) / 100);
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
}

export interface Hours {
  total: number;
  claude: number;
  focus: number;
  manual: number;
}

export interface ReportRow extends Hours {
  day: string;
}

export interface ReportBar extends Hours {
  /** First and last day of the bar within the range. */
  from: string;
  to: string;
}

export interface ReportModel {
  project: string;
  from: string;
  to: string;
  /** The range is invalid (From > To or a malformed date). */
  invalid: boolean;
  /** Only the days with hours (architecture.md 10.6). */
  rows: ReportRow[];
  totals: Hours;
  unit: 'day' | 'week';
  /** All the days or weeks of the range, empty ones too. */
  bars: ReportBar[];
}

const zero = (): Hours => ({ total: 0, claude: 0, focus: 0, manual: 0 });

function add(a: Hours, b: Hours): void {
  a.total += b.total;
  a.claude += b.claude;
  a.focus += b.focus;
  a.manual += b.manual;
}

/** With more than 31 days, bars per week (architecture.md 10.6). */
export const WEEKLY_AFTER_DAYS = 31;

/** Monday of the day's week. */
export function weekStart(day: string): string {
  const dow = new Date(dayStartMs(day)).getDay(); // 0 = Sunday
  return addDays(day, -((dow + 6) % 7));
}

/** `days` are those from `projectDays` for `from`..`to` (empty if the range is invalid). */
export function buildReport(project: string, from: string, to: string, days: readonly DayTime[]): ReportModel {
  const invalid = daysBetween(from, to).length === 0;
  const all: ReportRow[] = days.map((d) => ({
    day: d.day,
    total: toCenti(d.totalMs),
    claude: toCenti(d.claudeMs),
    focus: toCenti(d.focusMs),
    manual: toCenti(d.manualMs),
  }));
  const totals = zero();
  for (const r of all) add(totals, r);
  const unit = all.length > WEEKLY_AFTER_DAYS ? 'week' : 'day';
  const bars: ReportBar[] = [];
  for (const r of all) {
    const last = bars[bars.length - 1];
    if (unit === 'week' && last && weekStart(r.day) === weekStart(last.from)) {
      add(last, r);
      last.to = r.day;
    } else {
      bars.push({ from: r.day, to: r.day, total: r.total, claude: r.claude, focus: r.focus, manual: r.manual });
    }
  }
  return { project, from, to, invalid, rows: all.filter((r) => r.total > 0), totals, unit, bars };
}

// --- CSV --------------------------------------------------------------------------------

export const CSV_HEADER = 'date,total_hours,claude_hours,focus_hours,manual_hours';

/** architecture.md 10.6: comma, decimal point, CRLF, final `total` row. UTF-8 without BOM is up to the writer. */
export function toCsv(m: ReportModel): string {
  const line = (date: string, h: Hours) =>
    [date, formatCenti(h.total), formatCenti(h.claude), formatCenti(h.focus), formatCenti(h.manual)].join(',');
  return [CSV_HEADER, ...m.rows.map((r) => line(r.day, r)), line('total', m.totals)].join('\r\n') + '\r\n';
}

/** `<project>_<from>_<to>.csv`, without characters Windows does not allow in a file name. */
export function csvFileName(m: ReportModel): string {
  const safe = m.project.replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').replace(/[. ]+$/, '') || 'project';
  return `${safe}_${m.from}_${m.to}.csv`;
}

// --- SVG --------------------------------------------------------------------------------

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const CHART = { height: 200, top: 18, bottom: 22, minWidth: 480, slotDay: 30, slotWeek: 44, maxBar: 24, maxLabels: 16 };

/** Bar with rounded top corners (4 px) and a straight base on the axis. */
function barPath(x: number, y: number, w: number, h: number): string {
  const r = Math.min(4, w / 2, h);
  const f = (n: number) => Number(n.toFixed(2));
  return `M${f(x)},${f(y + h)}V${f(y + r)}Q${f(x)},${f(y)} ${f(x + r)},${f(y)}H${f(x + w - r)}Q${f(x + w)},${f(y)} ${f(x + w)},${f(y + r)}V${f(y + h)}Z`;
}

const shortDay = (day: string) => day.slice(5); // MM-DD

/**
 * Bar chart of one series (total). No legend: the title names it. Each bar has
 * its value on top and a full-height hover area with the breakdown in `<title>`. The
 * colors come from classes (the CSP does not allow `style` attributes).
 */
export function renderChart(m: ReportModel): string {
  const n = m.bars.length;
  if (!n) return '';
  const slot = m.unit === 'week' ? CHART.slotWeek : CHART.slotDay;
  const width = Math.max(CHART.minWidth, n * slot);
  const step = width / n;
  const plot = CHART.height - CHART.top - CHART.bottom;
  const base = CHART.top + plot;
  const max = Math.max(...m.bars.map((b) => b.total), 1);
  const barW = Math.min(CHART.maxBar, step - 2);
  const every = Math.ceil(n / CHART.maxLabels);
  const parts: string[] = [];
  m.bars.forEach((b, i) => {
    const cx = step * i + step / 2;
    const when = b.from === b.to ? b.from : `${b.from} – ${b.to}`;
    const tip = S.barTooltip(when, formatCenti(b.total), formatCenti(b.claude), formatCenti(b.focus), formatCenti(b.manual));
    parts.push(`<g class="bar"><title>${escapeHtml(tip)}</title>`);
    parts.push(`<rect class="hit" x="${(step * i).toFixed(2)}" y="0" width="${step.toFixed(2)}" height="${CHART.height}"/>`);
    if (b.total > 0) {
      const h = Math.max(1, (b.total / max) * plot);
      parts.push(`<path class="mark" d="${barPath(cx - barW / 2, base - h, barW, h)}"/>`);
      parts.push(`<text class="val" x="${cx.toFixed(2)}" y="${(base - h - 4).toFixed(2)}">${formatCenti(b.total)}</text>`);
    }
    if (i % every === 0) {
      parts.push(`<text class="tick" x="${cx.toFixed(2)}" y="${CHART.height - 6}">${shortDay(b.from)}</text>`);
    }
    parts.push('</g>');
  });
  const title = m.unit === 'week' ? S.chartWeeks : S.chartDays;
  return (
    `<svg class="chart" width="${width}" height="${CHART.height}" viewBox="0 0 ${width} ${CHART.height}" role="img" aria-label="${escapeHtml(title)}">` +
    `<line class="axis" x1="0" x2="${width}" y1="${base}" y2="${base}"/>` +
    parts.join('') +
    '</svg>'
  );
}

// --- Report image (D55) --------------------------------------------------------------------

/** Fixed light palette: the image is pasted outside VS Code, regardless of the theme. */
const IMG_COLORS = { bg: '#ffffff', text: '#1f1f1f', muted: '#616161', axis: '#d4d4d4', bar: '#2f6fde' };
const IMG = { pad: 32, minWidth: 800, chartTop: 206, plot: 200, font: 'Segoe UI, sans-serif' };

/**
 * Self-contained SVG to copy as PNG: project, range, total and chart. Never the table
 * or the breakdown. Colors in attributes (it is loaded as an image: it cannot see the theme variables).
 * Empty with an invalid range.
 */
export function renderReportImageSvg(m: ReportModel): string {
  const n = m.bars.length;
  if (m.invalid || !n) return '';
  const c = IMG_COLORS;
  const e = escapeHtml;
  const slot = m.unit === 'week' ? CHART.slotWeek : CHART.slotDay;
  const width = Math.max(IMG.minWidth, 2 * IMG.pad + n * slot);
  const step = (width - 2 * IMG.pad) / n;
  const base = IMG.chartTop + IMG.plot;
  const height = base + 36;
  const max = Math.max(...m.bars.map((b) => b.total), 1);
  const barW = Math.min(CHART.maxBar, step - 2);
  const every = Math.ceil(n / CHART.maxLabels);
  const f = (v: number) => v.toFixed(2);
  const bars: string[] = [];
  m.bars.forEach((b, i) => {
    const cx = IMG.pad + step * i + step / 2;
    if (b.total > 0) {
      const h = Math.max(1, (b.total / max) * IMG.plot);
      bars.push(`<path fill="${c.bar}" d="${barPath(cx - barW / 2, base - h, barW, h)}"/>`);
      bars.push(`<text x="${f(cx)}" y="${f(base - h - 5)}" font-size="11" fill="${c.text}" text-anchor="middle">${formatCenti(b.total)}</text>`);
    }
    if (i % every === 0) {
      bars.push(`<text x="${f(cx)}" y="${base + 20}" font-size="11" fill="${c.muted}" text-anchor="middle">${shortDay(b.from)}</text>`);
    }
  });
  const x = IMG.pad;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${IMG.font}">` +
    `<rect width="${width}" height="${height}" fill="${c.bg}"/>` +
    `<text x="${x}" y="46" font-size="24" font-weight="600" fill="${c.text}">${e(m.project)}</text>` +
    `<text x="${x}" y="72" font-size="14" fill="${c.muted}">${e(S.reportRange(m.from, m.to))}</text>` +
    `<text x="${x}" y="106" font-size="13" fill="${c.muted}">${e(S.totalHours)}</text>` +
    `<text x="${x}" y="142" fill="${c.text}"><tspan font-size="34" font-weight="600">${formatCenti(m.totals.total)} h</tspan>` +
    `<tspan dx="12" font-size="16" fill="${c.muted}">${formatCentiHM(m.totals.total)}</tspan></text>` +
    `<text x="${x}" y="182" font-size="14" font-weight="600" fill="${c.text}">${e(m.unit === 'week' ? S.chartWeeks : S.chartDays)}</text>` +
    `<line x1="${x}" x2="${width - x}" y1="${base}" y2="${base}" stroke="${c.axis}" stroke-width="1"/>` +
    bars.join('') +
    '</svg>'
  );
}

/** Safe JS literal inside `<script>` (no `</script>` or `<!--`). */
const jsLiteral = (v: unknown): string => JSON.stringify(v).replace(/</g, '\\u003c');

// --- Webview HTML --------------------------------------------------------------------------

export interface ReportPage {
  model: ReportModel;
  /** Selector projects (architecture.md 10.6), with `model.project` among them. */
  projects: readonly string[];
  /** Saved `lastEnd` of the project, or `null`. */
  lastEnd: string | null;
  showBreakdown: boolean;
  /** Files in time\ that could not be read. */
  unreadable: number;
  nonce: string;
}

/** Messages from the webview to the extension. */
export type ReportMessage =
  | { type: 'change'; project: string; from: string; to: string }
  | { type: 'refresh' }
  | { type: 'export' }
  | { type: 'mark' }
  | { type: 'breakdown'; on: boolean }
  | { type: 'copied' }
  | { type: 'copyFailed'; error: string };

/** Maximum length of the copy error shown. */
const MAX_COPY_ERROR = 300;

/** Validates a webview message; `null` if it is not a known one. */
export function parseReportMessage(msg: unknown): ReportMessage | null {
  if (!msg || typeof msg !== 'object') return null;
  const o = msg as Record<string, unknown>;
  switch (o.type) {
    case 'change':
      return typeof o.project === 'string' && typeof o.from === 'string' && typeof o.to === 'string'
        ? { type: 'change', project: o.project, from: o.from, to: o.to }
        : null;
    case 'refresh':
    case 'export':
    case 'mark':
    case 'copied':
      return { type: o.type };
    case 'breakdown':
      return typeof o.on === 'boolean' ? { type: 'breakdown', on: o.on } : null;
    case 'copyFailed':
      return typeof o.error === 'string' ? { type: 'copyFailed', error: o.error.slice(0, MAX_COPY_ERROR) } : null;
    default:
      return null;
  }
}

const STYLE = `
body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 0 16px 24px; }
.controls { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; padding: 12px 0; border-bottom: 1px solid var(--vscode-panel-border); }
.controls label { display: flex; flex-direction: column; gap: 4px; font-size: 0.9em; color: var(--vscode-descriptionForeground); }
.controls .check { flex-direction: row; align-items: center; }
select, input[type=date] { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); padding: 3px 4px; font: inherit; }
button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 5px 12px; font: inherit; cursor: pointer; }
button:hover { background: var(--vscode-button-hoverBackground); }
button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
button:disabled { opacity: 0.5; cursor: default; }
h1 { font-size: 1.4em; font-weight: 600; margin: 16px 0 2px; }
.muted { color: var(--vscode-descriptionForeground); }
.error { color: var(--vscode-errorForeground); margin: 12px 0; }
.warn { color: var(--vscode-editorWarning-foreground); margin: 8px 0; }
.total { margin: 16px 0; }
.total .num { font-size: 2.2em; font-weight: 600; font-variant-numeric: tabular-nums; }
.total .hm { margin-left: 8px; }
h2 { font-size: 1em; font-weight: 600; margin: 20px 0 6px; }
.chart { max-width: 100%; height: auto; display: block; }
.chart .axis { stroke: var(--vscode-panel-border); stroke-width: 1; }
.chart .mark { fill: var(--vscode-charts-blue); }
.chart .hit { fill: transparent; }
.chart .bar:hover .mark { opacity: 0.8; }
.chart .bar:hover .hit { fill: var(--vscode-list-hoverBackground); }
.chart text { fill: var(--vscode-descriptionForeground); font-size: 10px; text-anchor: middle; font-variant-numeric: tabular-nums; }
.chart .val { fill: var(--vscode-foreground); }
table { border-collapse: collapse; margin-top: 8px; font-variant-numeric: tabular-nums; }
th, td { padding: 3px 14px 3px 0; text-align: right; }
th:first-child, td:first-child { text-align: left; }
th { font-weight: 600; border-bottom: 1px solid var(--vscode-panel-border); }
tfoot td { font-weight: 600; border-top: 1px solid var(--vscode-panel-border); }
table:not(.breakdown) .src { display: none; }
.note { font-size: 0.9em; margin-top: 6px; }
table:not(.breakdown) + .note { display: none; }
`;

const SCRIPT = `
const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);
const change = () => vscode.postMessage({ type: 'change', project: $('project').value, from: $('from').value, to: $('to').value });
for (const id of ['project', 'from', 'to']) $(id).addEventListener('change', change);
$('refresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
$('export').addEventListener('click', () => vscode.postMessage({ type: 'export' }));
$('mark').addEventListener('click', () => vscode.postMessage({ type: 'mark' }));
$('breakdown').addEventListener('change', (e) => {
  const on = e.target.checked;
  const table = $('days');
  if (table) table.classList.toggle('breakdown', on);
  vscode.postMessage({ type: 'breakdown', on });
});
// Copy as Image (D55, spike S18): SVG → Image (blob:) → canvas ×2 → PNG. The promise goes inside the
// ClipboardItem so clipboard.write is called in the same click.
function toPng(svg) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    const img = new Image();
    img.onload = () => {
      const scale = 2;
      const c = document.createElement('canvas');
      c.width = img.width * scale;
      c.height = img.height * scale;
      const ctx = c.getContext('2d');
      ctx.scale(scale, scale);
      ctx.drawImage(img, 0, 0);
      URL.revokeObjectURL(url);
      c.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encoding failed'))), 'image/png');
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('the image could not be drawn')); };
    img.src = url;
  });
}
$('copy').addEventListener('click', () => {
  if (!IMAGE) return;
  const btn = $('copy');
  btn.disabled = true;
  let done;
  try {
    done = navigator.clipboard.write([new ClipboardItem({ 'image/png': toPng(IMAGE) })]);
  } catch (e) {
    done = Promise.reject(e);
  }
  done.then(
    () => vscode.postMessage({ type: 'copied' }),
    (e) => vscode.postMessage({ type: 'copyFailed', error: String((e && e.message) || e) }),
  ).finally(() => { btn.disabled = false; });
});
`;

export function renderReportHtml(p: ReportPage): string {
  const m = p.model;
  const e = escapeHtml;
  const nonce = e(p.nonce);
  const options = p.projects
    .map((name) => `<option value="${e(name)}"${name === m.project ? ' selected' : ''}>${e(name)}</option>`)
    .join('');
  const disabled = m.invalid ? ' disabled' : '';
  const controls =
    `<div class="controls">` +
    `<label>${e(S.reportProject)}<select id="project">${options}</select></label>` +
    `<label>${e(S.reportFrom)}<input type="date" id="from" value="${e(m.from)}"></label>` +
    `<label>${e(S.reportTo)}<input type="date" id="to" value="${e(m.to)}"></label>` +
    `<button id="refresh" class="secondary">${e(S.reportRefresh)}</button>` +
    `<button id="export"${disabled}>${e(S.exportCsv)}</button>` +
    `<button id="mark" class="secondary"${disabled}>${e(S.markReported)}</button>` +
    `<button id="copy" class="secondary"${disabled}>${e(S.copyImage)}</button>` +
    `<label class="check"><input type="checkbox" id="breakdown"${p.showBreakdown ? ' checked' : ''}> ${e(S.showBreakdown)}</label>` +
    `</div>`;
  const header =
    `<h1>${e(m.project)}</h1>` +
    `<div class="muted">${e(S.reportRange(m.from, m.to))} · ${e(p.lastEnd ? S.lastReported(p.lastEnd) : S.neverReported)}</div>` +
    (p.unreadable ? `<div class="warn">${e(S.unreadableTimeFiles(p.unreadable))}</div>` : '');
  let body: string;
  if (m.invalid) {
    body = `<div class="error">${e(S.invalidRange)}</div>`;
  } else {
    const total =
      `<div class="total"><span class="muted">${e(S.totalHours)}</span><br>` +
      `<span class="num">${formatCenti(m.totals.total)} h</span><span class="hm muted">${formatCentiHM(m.totals.total)}</span></div>`;
    const chart = `<h2>${e(m.unit === 'week' ? S.chartWeeks : S.chartDays)}</h2>${renderChart(m)}`;
    const cells = (h: Hours) =>
      `<td>${formatCenti(h.total)}</td>` +
      `<td class="src">${formatCenti(h.claude)}</td><td class="src">${formatCenti(h.focus)}</td><td class="src">${formatCenti(h.manual)}</td>`;
    const table = m.rows.length
      ? `<table id="days"${p.showBreakdown ? ' class="breakdown"' : ''}>` +
        `<thead><tr><th>${e(S.colDate)}</th><th>${e(S.colHours)}</th>` +
        `<th class="src">${e(S.colClaude)}</th><th class="src">${e(S.colFocus)}</th><th class="src">${e(S.colManual)}</th></tr></thead>` +
        `<tbody>${m.rows.map((r) => `<tr><td>${r.day}</td>${cells(r)}</tr>`).join('')}</tbody>` +
        `<tfoot><tr><td>${e(S.colTotal)}</td>${cells(m.totals)}</tr></tfoot></table>` +
        `<div class="note muted">${e(S.breakdownNote)}</div>`
      : `<p class="muted">${e(S.noTimeInRange)}</p>`;
    body = total + chart + table;
  }
  return (
    `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">` +
    // `img-src blob:`: only to draw the report image on the canvas (D55).
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src blob:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1.0">` +
    `<title>${e(S.reportTitle)}</title><style nonce="${nonce}">${STYLE}</style></head>` +
    `<body>${controls}${header}${body}` +
    `<script nonce="${nonce}">const IMAGE = ${jsLiteral(renderReportImageSvg(m) || null)};${SCRIPT}</script></body></html>`
  );
}
