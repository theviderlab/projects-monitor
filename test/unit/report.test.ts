import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildReport,
  csvFileName,
  formatCenti,
  formatCentiHM,
  parseReportMessage,
  renderChart,
  renderReportHtml,
  renderReportImageSvg,
  ReportPage,
  toCenti,
  toCsv,
  weekStart,
} from '../../src/core/report';
import { defaultRange, lastEndFor, markReported, parseReports, readReports, ReportsFileError } from '../../src/core/reportsFile';
import { daysBetween, DayTime } from '../../src/core/timeTracking';

const MIN = 60_000;
const H = 60 * MIN;

const day = (d: string, totalMs: number, claudeMs = 0, focusMs = 0, manualMs = 0): DayTime => ({ day: d, totalMs, claudeMs, focusMs, manualMs });
const emptyDays = (from: string, to: string) => daysBetween(from, to).map((d) => day(d, 0));

// --- Hours --------------------------------------------------------------------------------

test('hours: hundredths, two decimals and h:mm', () => {
  assert.equal(toCenti(82 * H + 25.8 * MIN), 8243);
  assert.equal(toCenti(20 * MIN), 33);
  assert.equal(formatCenti(8243), '82.43');
  assert.equal(formatCenti(5), '0.05');
  assert.equal(formatCentiHM(8243), '82:26');
  assert.equal(formatCentiHM(0), '0:00');
  assert.equal(formatCentiHM(199), '1:59');
});

// --- Model --------------------------------------------------------------------------------

test('buildReport: the table has only the days with hours; the total adds the rounded days', () => {
  const days = [
    day('2026-11-24', 20 * MIN, 20 * MIN), day('2026-11-25', 0), day('2026-11-26', 20 * MIN, 0, 20 * MIN),
    day('2026-11-27', 20 * MIN, 0, 0, 20 * MIN), day('2026-11-28', 10_000),
  ];
  const m = buildReport('Alpha', '2026-11-24', '2026-11-28', days);
  assert.equal(m.invalid, false);
  assert.equal(m.unit, 'day');
  assert.deepEqual(m.rows.map((r) => r.day), ['2026-11-24', '2026-11-26', '2026-11-27']);
  // 3 × 0.33 = 0.99, not 1.00: the CSV column adds up.
  assert.deepEqual(m.totals, { total: 99, claude: 33, focus: 33, manual: 33 });
  assert.equal(m.bars.length, 5);
});

test('buildReport: more than 31 days → bars per week from Monday to Sunday, clipped to the range', () => {
  assert.equal(weekStart('2026-11-26'), '2026-11-23'); // Thursday → Monday
  assert.equal(weekStart('2026-11-23'), '2026-11-23');
  assert.equal(weekStart('2026-11-29'), '2026-11-23'); // Sunday
  const days = emptyDays('2026-11-26', '2027-01-04').map((d) => (d.day === '2026-11-29' || d.day === '2026-12-01' ? day(d.day, H) : d));
  const m = buildReport('Alpha', '2026-11-26', '2027-01-04', days);
  assert.equal(m.unit, 'week');
  assert.deepEqual(m.bars.map((b) => [b.from, b.to, b.total]), [
    ['2026-11-26', '2026-11-29', 100],
    ['2026-11-30', '2026-12-06', 100],
    ['2026-12-07', '2026-12-13', 0],
    ['2026-12-14', '2026-12-20', 0],
    ['2026-12-21', '2026-12-27', 0],
    ['2026-12-28', '2027-01-03', 0],
    ['2027-01-04', '2027-01-04', 0],
  ]);
  // The table is still daily.
  assert.deepEqual(m.rows.map((r) => r.day), ['2026-11-29', '2026-12-01']);
  // Exactly 31 days is still per day.
  assert.equal(buildReport('A', '2026-12-01', '2026-12-31', emptyDays('2026-12-01', '2026-12-31')).unit, 'day');
});

test('buildReport: invalid range', () => {
  const m = buildReport('Alpha', '2026-11-28', '2026-11-24', []);
  assert.equal(m.invalid, true);
  assert.deepEqual(m.rows, []);
  assert.equal(buildReport('Alpha', '', '2026-11-24', []).invalid, true);
});

// --- CSV ----------------------------------------------------------------------------------

test('toCsv: columns, CRLF, decimal point and total row matching the table (criterion 5)', () => {
  const m = buildReport('Alpha', '2026-11-24', '2026-11-26', [
    day('2026-11-24', 90 * MIN, H, 45 * MIN, 0), day('2026-11-25', 0), day('2026-11-26', 20 * MIN, 0, 0, 20 * MIN),
  ]);
  assert.equal(
    toCsv(m),
    'date,total_hours,claude_hours,focus_hours,manual_hours\r\n' +
      '2026-11-24,1.50,1.00,0.75,0.00\r\n' +
      '2026-11-26,0.33,0.00,0.00,0.33\r\n' +
      'total,1.83,1.00,0.75,0.33\r\n',
  );
});

test('csvFileName: project and range, without characters invalid on Windows', () => {
  const m = buildReport('a/b:c*', '2026-11-01', '2026-11-30', []);
  assert.equal(csvFileName(m), 'a_b_c__2026-11-01_2026-11-30.csv');
});

// --- SVG and HTML -------------------------------------------------------------------------

test('renderChart: one hover area per bar, value only on those with hours, no style attributes', () => {
  const m = buildReport('Alpha', '2026-11-24', '2026-11-26', [day('2026-11-24', H, H), day('2026-11-25', 0), day('2026-11-26', 2 * H, 0, 2 * H)]);
  const svg = renderChart(m);
  assert.equal((svg.match(/<g class="bar">/g) ?? []).length, 3);
  assert.equal((svg.match(/class="mark"/g) ?? []).length, 2);
  assert.deepEqual([...svg.matchAll(/class="val"[^>]*>([^<]+)</g)].map((x) => x[1]), ['1.00', '2.00']);
  assert.match(svg, /<title>2026-11-24: 1\.00 h \(Claude 1\.00 · Focus 0\.00 · Manual 0\.00\)<\/title>/);
  assert.doesNotMatch(svg, /style=/);
  assert.equal(renderChart(buildReport('A', '2026-11-24', '2026-11-23', [])), '');
});

const page = (over: Partial<ReportPage> = {}): ReportPage => ({
  model: buildReport('<b>Alpha</b>', '2026-11-24', '2026-11-25', [day('2026-11-24', H, H), day('2026-11-25', 0)]),
  projects: ['<b>Alpha</b>', 'Beta'],
  lastEnd: '2026-11-23',
  showBreakdown: false,
  unreadable: 0,
  nonce: 'N0nce',
  ...over,
});

test('renderReportHtml: CSP with nonce, every script and style with nonce, escaped texts', () => {
  const html = renderReportHtml(page());
  assert.match(html, /content="default-src 'none'; img-src blob:; style-src 'nonce-N0nce'; script-src 'nonce-N0nce';"/);
  assert.equal((html.match(/<script(?![^>]*nonce="N0nce")/g) ?? []).length, 0);
  assert.equal((html.match(/<style(?![^>]*nonce="N0nce")/g) ?? []).length, 0);
  assert.doesNotMatch(html, / style=/);
  assert.doesNotMatch(html, /<b>Alpha/);
  assert.match(html, /<option value="&lt;b&gt;Alpha&lt;\/b&gt;" selected>/);
  assert.match(html, /Last reported through 2026-11-23/);
  assert.match(html, /<span class="num">1\.00 h<\/span><span class="hm muted">1:00<\/span>/);
  assert.match(html, /<table id="days">/);
  assert.doesNotMatch(html, / disabled>/);
});

test('renderReportHtml: breakdown, invalid range, no hours and unreadable files', () => {
  assert.match(renderReportHtml(page({ showBreakdown: true })), /<table id="days" class="breakdown">/);
  const invalid = renderReportHtml(page({ model: buildReport('Alpha', '2026-11-25', '2026-11-24', []), lastEnd: null }));
  assert.match(invalid, /From must be on or before To\./);
  assert.match(invalid, /<button id="export" disabled>/);
  assert.match(invalid, /<button id="mark" class="secondary" disabled>/);
  assert.match(invalid, /<button id="copy" class="secondary" disabled>/);
  assert.match(invalid, /const IMAGE = null;/);
  assert.match(invalid, /Not reported yet/);
  const empty = renderReportHtml(page({ model: buildReport('Alpha', '2026-11-25', '2026-11-25', [day('2026-11-25', 0)]) }));
  assert.match(empty, /No time recorded in this range\./);
  assert.match(renderReportHtml(page({ unreadable: 2 })), /2 time files couldn&#39;t be read/);
});

test('renderReportImageSvg: project, range, total and chart with fixed colors; no table or breakdown', () => {
  const m = buildReport('A & <B>', '2026-11-24', '2026-11-26', [day('2026-11-24', H, H), day('2026-11-25', 0), day('2026-11-26', 2 * H, 0, 2 * H)]);
  const svg = renderReportImageSvg(m);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="800" /);
  assert.match(svg, />A &amp; &lt;B&gt;<\/text>/);
  assert.match(svg, />2026-11-24 to 2026-11-26</);
  assert.match(svg, />3\.00 h<\/tspan><tspan[^>]*>3:00</);
  assert.match(svg, />Hours per day</);
  assert.match(svg, /<rect width="800" height="\d+" fill="#ffffff"\/>/);
  assert.equal((svg.match(/<path fill="#2f6fde"/g) ?? []).length, 2);
  assert.deepEqual([...svg.matchAll(/fill="#1f1f1f" text-anchor="middle">([^<]+)</g)].map((x) => x[1]), ['1.00', '2.00']);
  // No theme variables, classes, table, breakdown or tooltips.
  assert.doesNotMatch(svg, /var\(|class=|<title>|Claude|Focus|Manual|<table/);
  // Many bars: it widens so the values do not overlap.
  const long = buildReport('A', '2026-12-01', '2026-12-31', emptyDays('2026-12-01', '2026-12-31'));
  assert.match(renderReportImageSvg(long), /width="994"/);
  assert.equal(renderReportImageSvg(buildReport('A', '2026-11-24', '2026-11-23', [])), '');
});

test('renderReportHtml: the image goes as a JS literal that cannot close the <script>', () => {
  const html = renderReportHtml(page({ model: buildReport('</script><script>x()', '2026-11-24', '2026-11-24', [day('2026-11-24', H)]) }));
  const script = html.slice(html.lastIndexOf('<script'));
  assert.equal((script.match(/<\/script>/g) ?? []).length, 1);
  assert.match(script, /const IMAGE = "\\u003csvg /);
  assert.match(html, /<button id="copy" class="secondary">Copy as Image<\/button>/);
});

test('parseReportMessage: only known, well-formed messages', () => {
  assert.deepEqual(parseReportMessage({ type: 'change', project: 'A', from: '2026-11-01', to: '2026-11-30' }), {
    type: 'change', project: 'A', from: '2026-11-01', to: '2026-11-30',
  });
  assert.deepEqual(parseReportMessage({ type: 'export', extra: 1 }), { type: 'export' });
  assert.deepEqual(parseReportMessage({ type: 'breakdown', on: true }), { type: 'breakdown', on: true });
  assert.equal(parseReportMessage({ type: 'change', project: 'A' }), null);
  assert.equal(parseReportMessage({ type: 'breakdown', on: 'yes' }), null);
  assert.deepEqual(parseReportMessage({ type: 'copied' }), { type: 'copied' });
  assert.deepEqual(parseReportMessage({ type: 'copyFailed', error: 'denied' }), { type: 'copyFailed', error: 'denied' });
  assert.equal((parseReportMessage({ type: 'copyFailed', error: 'x'.repeat(1000) }) as { error: string }).error.length, 300);
  assert.equal(parseReportMessage({ type: 'copyFailed' }), null);
  assert.equal(parseReportMessage({ type: 'eval' }), null);
  assert.equal(parseReportMessage(null), null);
});

// --- reports.json -------------------------------------------------------------------------

test('defaultRange: day after lastEnd, never after today; without a report, the first of the month', () => {
  assert.deepEqual(defaultRange('2026-11-22', '2026-11-27'), { from: '2026-11-23', to: '2026-11-27' });
  assert.deepEqual(defaultRange('2026-11-27', '2026-11-27'), { from: '2026-11-27', to: '2026-11-27' });
  assert.deepEqual(defaultRange('2026-11-30', '2026-11-27'), { from: '2026-11-27', to: '2026-11-27' });
  assert.deepEqual(defaultRange(null, '2026-11-27'), { from: '2026-11-01', to: '2026-11-27' });
});

test('parseReports / lastEndFor: tolerant and case-insensitive', () => {
  const r = parseReports(JSON.stringify({ version: 1, projects: { Alpha: { lastEnd: '2026-11-22', reportedAt: 'x' }, Bad: { lastEnd: 'nope' }, X: 3 } }));
  assert.deepEqual(Object.keys(r), ['Alpha']);
  assert.equal(lastEndFor(r, 'alpha'), '2026-11-22');
  assert.equal(lastEndFor(r, 'beta'), null);
  assert.deepEqual(parseReports('{ not json'), {});
});

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-reports-'));
  return { dir, file: path.join(dir, 'reports.json'), lock: path.join(dir, 'reports.lock') };
}

test('markReported: creates the file, never goes back, replaces another capitalization and keeps the rest', async () => {
  const s = sandbox();
  const now = () => '2026-11-27T12:00:00.000Z';
  assert.equal(await markReported(s.file, s.lock, 'Alpha', '2026-11-22', now), '2026-11-22');
  fs.writeFileSync(s.file, JSON.stringify({ version: 1, extra: true, projects: { ALPHA: { lastEnd: '2026-11-22', reportedAt: '' }, Beta: { lastEnd: '2026-10-31', custom: 1 } } }));
  // Re-exporting an old period does not move lastEnd back.
  assert.equal(await markReported(s.file, s.lock, 'alpha', '2026-10-31', now), '2026-11-22');
  assert.equal(await markReported(s.file, s.lock, 'Alpha', '2026-11-30', now), '2026-11-30');
  const raw = JSON.parse(fs.readFileSync(s.file, 'utf8'));
  assert.equal(raw.extra, true);
  assert.deepEqual(Object.keys(raw.projects).sort(), ['Alpha', 'Beta']);
  assert.deepEqual(raw.projects.Alpha, { lastEnd: '2026-11-30', reportedAt: '2026-11-27T12:00:00.000Z' });
  assert.equal(raw.projects.Beta.custom, 1);
  assert.equal(lastEndFor(await readReports(s.file), 'ALPHA'), '2026-11-30');
  assert.equal(fs.existsSync(s.lock), false);
  fs.rmSync(s.dir, { recursive: true, force: true });
});

test('markReported: an unreadable file or one from a later version is not rewritten', async () => {
  const s = sandbox();
  for (const [text, reason] of [['{ not json', 'unreadable'], ['{"version":2,"projects":{}}', 'version'], ['{"version":1,"projects":[]}', 'unreadable']] as const) {
    fs.writeFileSync(s.file, text);
    await assert.rejects(markReported(s.file, s.lock, 'Alpha', '2026-11-30'), (err: unknown) => err instanceof ReportsFileError && err.reason === reason);
    assert.equal(fs.readFileSync(s.file, 'utf8'), text);
  }
  await assert.rejects(markReported(s.file, s.lock, 'Alpha', '30/11/2026'));
  fs.rmSync(s.dir, { recursive: true, force: true });
});
