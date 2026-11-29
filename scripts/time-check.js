// Time tracking diagnostics (development tool, read-only).
// Reads the real time\ folder with the same src/core/ code the report uses (compiled to
// out/) and shows: 1) format problems in the files, 2) the event timeline
// since an instant, with the derived closures checked against the transcript, 3) the spans
// already attributed per project, with their union, and 4) the hours per day as the report shows
// them, with the option to compare an exported CSV. Writes nothing.
//
// Usage: node scripts/time-check.js [--since today|2h|30m|HH:mm|YYYY-MM-DD|ISO]
//        [--project <name>] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--csv <file>]
//        [--workspaces <folder>]
// Requires `npm run build` (make time-check does it). Exits with 1 if it found problems.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const OUT = path.resolve(__dirname, '..', 'out', 'src', 'core');
const core = (m) => require(path.join(OUT, m));
const { monitorPaths } = core('paths');
const { readCatalog, expandFolderSetting, stripJsonc } = core('catalog');
const { readSessionsDir } = core('sessions');
const { parseLiveness } = core('liveness');
const { deriveView } = core('derive');
const { InterruptDetector, INTERRUPTIBLE, INTERRUPT_MARK, isTranscriptPath } = core('transcript');
const { readWindowsMap, parseWindowsMap } = core('windowsMap');
const { parseManual } = core('manualTime');
const { parseReports, lastEndFor, defaultRange } = core('reportsFile');
const { parseOpen } = core('focusClock');
const T = core('timeTracking');
const { buildReport, toCsv, formatCenti, formatCentiHM } = core('report');

// --- Arguments ----------------------------------------------------------------------------

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([\w-]+)$/.exec(argv[i]);
    if (!m) fail(`unexpected argument: ${argv[i]}`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) fail(`--${m[1]} needs a value`);
    out[m[1]] = v;
    i++;
  }
  return out;
}

function fail(msg) {
  console.error(`time-check: ${msg}`);
  process.exit(2);
}

const nowMs = Date.now();
const today = T.dayOf(nowMs);

function parseSince(s) {
  if (!s || s === 'today') return T.dayStartMs(today);
  let m = /^(\d+)([hm])$/.exec(s);
  if (m) return nowMs - Number(m[1]) * (m[2] === 'h' ? 3_600_000 : 60_000);
  m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (m) {
    const d = new Date(nowMs);
    d.setHours(Number(m[1]), Number(m[2]), Number(m[3] ?? 0), 0);
    return d.getTime();
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return T.dayStartMs(s);
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) fail(`invalid --since: ${s}`);
  return ms;
}

// --- Formatting ---------------------------------------------------------------------------

const pad = (n, w = 2) => String(n).padStart(w, '0');
function fmtTime(ms, withMs = false) {
  const d = new Date(ms);
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${withMs ? '.' + pad(d.getMilliseconds(), 3) : ''}`;
  return T.dayOf(ms) === today ? hms : `${T.dayOf(ms)} ${hms}`;
}
function fmtDur(ms) {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${pad(m)}m ${pad(s % 60)}s` : m ? `${m}m ${pad(s % 60)}s` : `${s}s`;
}
const short = (id) => (id ? String(id).slice(0, 8) : '--------');
const base = (p) => (p ? path.win32.basename(String(p).replace(/[\\/]+$/, '')) : '-');

const problems = [];
const notes = [];
const problem = (file, msg) => problems.push(`${file}: ${msg}`);
const note = (file, msg) => notes.push(`${file}: ${msg}`);

// --- Configuration ------------------------------------------------------------------------

function readVsCodeSettings() {
  const file = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Code', 'User', 'settings.json');
  try {
    return JSON.parse(stripJsonc(fs.readFileSync(file, 'utf8')));
  } catch {
    return {};
  }
}

// --- File checks --------------------------------------------------------------------------

const CLAUDE_KEYS = new Set(['v', 'at', 'state', 'reason', 'event', 'projectDir', 'windowId']);
const DERIVED_KEYS = new Set(['v', 'at', 'state', 'reason', 'derived', 'updatedAt']);
const FOCUS_KEYS = new Set(['v', 'start', 'end', 'workspaceFile', 'folders']);
const STATES = new Set(['working', 'needs_permission', 'needs_answer', 'idle', 'error', 'ended']);

function listFiles(dir) {
  try {
    return fs.readdirSync(dir).map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

/** File text with the common checks (BOM, CRLF, final LF); `null` if it cannot be read. */
function readChecked(file, { lines = true } = {}) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch (err) {
    problem(rel(file), `cannot be read (${err.code})`);
    return null;
  }
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) problem(rel(file), 'has a BOM (must be UTF-8 without BOM)');
  const text = buf.toString('utf8');
  if (lines) {
    if (text.includes('\r')) problem(rel(file), 'has CR (lines end in LF)');
    if (text && !text.endsWith('\n')) note(rel(file), 'the last line does not end in LF (write in progress?)');
  }
  return text;
}

let TIME_DIR = '';
const rel = (file) => path.relative(TIME_DIR, file) || file;

/** Objects of a .jsonl with their line number; invalid lines are problems. */
function jsonLines(file, text, allowed) {
  const out = [];
  text.split('\n').forEach((raw, i) => {
    const t = raw.trim();
    if (!t) return;
    let o;
    try {
      o = JSON.parse(t);
    } catch {
      problem(rel(file), `line ${i + 1} is not valid JSON`);
      return;
    }
    if (!o || typeof o !== 'object' || Array.isArray(o)) {
      problem(rel(file), `line ${i + 1} is not an object`);
      return;
    }
    const extra = Object.keys(o).filter((k) => !allowed.has(k));
    if (extra.length) problem(rel(file), `line ${i + 1} has unexpected keys: ${extra.join(', ')}`);
    out.push({ o, line: i + 1 });
  });
  return out;
}

function checkClaude(dir) {
  for (const file of listFiles(dir)) {
    if (!file.toLowerCase().endsWith('.jsonl')) continue;
    const text = readChecked(file);
    if (text === null) continue;
    let prev = null;
    for (const { o, line } of jsonLines(file, text, CLAUDE_KEYS)) {
      const at = Date.parse(o.at);
      if (Number.isNaN(at)) problem(rel(file), `line ${line}: invalid "at"`);
      if (!STATES.has(o.state)) problem(rel(file), `line ${line}: unknown state "${o.state}"`);
      if (prev) {
        if (at < prev.at) problem(rel(file), `line ${line}: "at" earlier than the previous line (out of order)`);
        // A session resumed after its file was purged writes even if the state is the
        // same ("there was no file", D43): expected on a SessionStart.
        if (o.state === prev.state) {
          const msg = `line ${line}: repeats the state "${o.state}" (${o.event ?? '?'})`;
          if (o.event === 'SessionStart') note(rel(file), `${msg}, expected if the session was resumed after being purged`);
          else problem(rel(file), `${msg}; only written on change`);
        }
      }
      prev = { at, state: o.state };
    }
  }
}

function checkDerived(dir) {
  for (const file of listFiles(dir)) {
    if (!file.toLowerCase().endsWith('.jsonl')) continue;
    const text = readChecked(file);
    if (text === null) continue;
    const seen = new Set();
    for (const { o, line } of jsonLines(file, text, DERIVED_KEYS)) {
      if (Number.isNaN(Date.parse(o.at))) problem(rel(file), `line ${line}: invalid "at"`);
      if (o.derived !== true) problem(rel(file), `line ${line}: missing "derived": true`);
      const ok = (o.reason === 'interrupted' && o.state === 'idle') || (o.reason === 'dead' && o.state === 'ended');
      if (!ok) problem(rel(file), `line ${line}: unexpected combination ${o.state}/${o.reason}`);
      const key = `${o.reason}|${o.updatedAt}`;
      if (seen.has(key)) problem(rel(file), `line ${line}: repeated closure for ${key} (written once per updatedAt)`);
      seen.add(key);
    }
  }
}

function checkFocus(dir, liveness) {
  for (const file of listFiles(dir)) {
    const lower = file.toLowerCase();
    const windowId = path.basename(file).split('.')[0];
    if (lower.endsWith('.open.json')) {
      const text = readChecked(file, { lines: false });
      if (text === null) continue;
      const o = parseOpen(text);
      if (!o) {
        problem(rel(file), 'cannot be interpreted');
        continue;
      }
      const renewedAgo = nowMs - fs.statSync(file).mtimeMs;
      const alive = liveness?.windows[windowId]?.alive;
      if (renewedAgo > 3 * 60_000 && alive !== true) {
        note(rel(file), `not renewed for ${fmtDur(renewedAgo)} and the window is not listed as alive: the leader should close it at its lastActiveAt`);
      } else if (renewedAgo > 2 * 60_000) {
        note(rel(file), `not renewed for ${fmtDur(renewedAgo)} (rewritten every 60 s)`);
      }
    } else if (lower.endsWith('.jsonl')) {
      const text = readChecked(file);
      if (text === null) continue;
      let prevEnd = -Infinity;
      for (const { o, line } of jsonLines(file, text, FOCUS_KEYS)) {
        const s = Date.parse(o.start);
        const e = Date.parse(o.end);
        if (Number.isNaN(s) || Number.isNaN(e)) problem(rel(file), `line ${line}: invalid start/end`);
        else if (e <= s) problem(rel(file), `line ${line}: end is not after start (zero-length spans are discarded)`);
        else if (s < prevEnd) {
          // The union absorbs it, but two spans open at once in one window should not exist.
          const msg = `line ${line}: overlaps ${fmtDur(prevEnd - s)} (${prevEnd - s} ms) with the previous span of the same window`;
          if (prevEnd - s < 5000) note(rel(file), msg);
          else problem(rel(file), msg);
        }
        if (!Number.isNaN(e)) prevEnd = Math.max(prevEnd, e);
      }
    }
  }
}

function checkManual(file) {
  if (!fs.existsSync(file)) return null;
  const text = readChecked(file, { lines: false });
  if (text === null) return null;
  let m;
  try {
    m = parseManual(text);
  } catch (err) {
    problem(rel(file), `unreadable (${err.reason || err.message}); the extension does not rewrite it`);
    return null;
  }
  // Several timers at once, but one per project (D47).
  const byProject = new Map();
  for (const e of m.entries.filter((x) => x.end === null)) {
    const k = e.project.trim().toLowerCase();
    byProject.set(k, [...(byProject.get(k) ?? []), e]);
  }
  for (const list of byProject.values()) {
    if (list.length > 1) problem(rel(file), `${list.length} timers running in ${list[0].project} (at most one per project)`);
  }
  if (m.unknown.length) note(rel(file), `${m.unknown.length} entries that are not understood (kept as is)`);
  for (const e of m.entries) {
    const s = Date.parse(e.start);
    const end = e.end === null ? null : Date.parse(e.end);
    if (e.note && /[\r\n]/.test(e.note)) problem(rel(file), `entry ${short(e.id)}: the note has line breaks`);
    if (end !== null && end <= s) problem(rel(file), `entry ${short(e.id)}: the end is not after the start`);
    if (s > nowMs || (end !== null && end > nowMs)) problem(rel(file), `entry ${short(e.id)}: ends or starts in the future`);
  }
  return m;
}

function checkJsonFile(file, parse) {
  if (!fs.existsSync(file)) return;
  const text = readChecked(file, { lines: false });
  if (text === null) return;
  try {
    JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    parse(text);
  } catch (err) {
    problem(rel(file), `unreadable (${err.reason || err.message})`);
  }
}

// --- Transcripts --------------------------------------------------------------------------

function findTranscript(sid, record, claudeDir) {
  if (record && isTranscriptPath(record.transcriptPath) && fs.existsSync(record.transcriptPath)) return record.transcriptPath;
  const projects = path.join(claudeDir, 'projects');
  for (const d of listFiles(projects)) {
    const f = path.join(d, `${sid}.jsonl`);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

/** Times of all the interruption marks in the transcript (`user` messages of the main session). */
function interruptMarks(file) {
  const out = [];
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const line of text.split('\n')) {
    if (!line.includes(INTERRUPT_MARK)) continue;
    try {
      const o = JSON.parse(line);
      if (o.type !== 'user' || o.isSidechain === true) continue;
      const c = o.message?.content;
      const has =
        (typeof c === 'string' && c.trimStart().startsWith(INTERRUPT_MARK)) ||
        (Array.isArray(c) && c.some((x) => x?.type === 'text' && typeof x.text === 'string' && x.text.trimStart().startsWith(INTERRUPT_MARK)));
      const ts = Date.parse(o.timestamp);
      if (has && !Number.isNaN(ts)) out.push(ts);
    } catch {
      // unreadable line: ignored
    }
  }
  return out;
}

// --- Main ---------------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sinceMs = parseSince(args.since);
  const paths = monitorPaths();
  TIME_DIR = paths.time;
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

  const settings = readVsCodeSettings();
  const wsRaw = args.workspaces ?? (settings['projectsMonitor.workspacesFolder'] ?? settings['claudeMonitor.workspacesFolder']) ?? '';
  const wsDir = expandFolderSetting(String(wsRaw), process.env, os.homedir());
  const projects = (wsDir && (await readCatalog(wsDir))) || [];
  const staleMinutes = Number((settings['projectsMonitor.staleMinutes'] ?? settings['claudeMonitor.staleMinutes']) ?? 60);
  const idleMinutes = Number((settings['projectsMonitor.focusIdleMinutes'] ?? settings['claudeMonitor.focusIdleMinutes']) ?? 10);

  let liveness = null;
  try {
    liveness = parseLiveness(fs.readFileSync(paths.liveness, 'utf8'));
  } catch {
    // no liveness.json
  }
  const { sessions } = await readSessionsDir(paths.sessions);
  const records = new Map(sessions.map((r) => [r.sessionId, r]));
  const detector = new InterruptDetector();
  const interrupted = new Set();
  for (const r of sessions) {
    if (INTERRUPTIBLE.has(r.state) && isTranscriptPath(r.transcriptPath) && (await detector.check(r.sessionId, r.transcriptPath, r.updatedAtMs))) {
      interrupted.add(r.sessionId);
    }
  }
  const views = new Map(sessions.map((r) => [r.sessionId, deriveView(r, { nowMs, staleMinutes, liveness, interrupted })]));
  const windows = (await readWindowsMap(paths.timeWindows)).windows;
  const ctx = { projects, windows, nowMs, staleMs: staleMinutes * 60_000, views };

  console.log(`time\\: ${paths.time}`);
  console.log(`Now: ${fmtTime(nowMs)}  ·  since: ${fmtTime(sinceMs)}`);
  console.log(
    `Catalog: ${wsDir ?? '(no workspacesFolder: everything goes to Other)'} (${projects.length} projects)  ·  staleMinutes ${staleMinutes}  ·  focusIdleMinutes ${idleMinutes}`,
  );

  // 1. Files
  checkClaude(paths.timeClaude);
  checkDerived(paths.timeDerived);
  checkFocus(paths.timeFocus, liveness);
  const manual = checkManual(paths.timeManual);
  checkJsonFile(paths.timeWindows, (t) => {
    const raw = JSON.parse(t.charCodeAt(0) === 0xfeff ? t.slice(1) : t);
    if (typeof raw.version === 'number' && raw.version > 1) throw new Error('later version');
    if (!raw.windows || typeof raw.windows !== 'object' || Array.isArray(raw.windows)) throw new Error('"windows" is not an object');
    parseWindowsMap(t);
  });
  checkJsonFile(paths.timeReports, parseReports);
  for (const f of listFiles(paths.time)) {
    if (/\.(lock|tmp)$/i.test(f)) note(rel(f), `a ${path.extname(f)} was left behind (${fmtDur(nowMs - fs.statSync(f).mtimeMs)} ago)`);
  }

  // 2. Windows
  console.log('\n== Windows (windows.json) ==');
  const winEntries = Object.entries(windows).sort((a, b) => (b[1].updatedAt || '').localeCompare(a[1].updatedAt || ''));
  if (!winEntries.length) console.log('  (empty)');
  for (const [id, w] of winEntries) {
    const alive = liveness?.windows[id]?.alive;
    const proj = T.projectForFocus(w.workspaceFile, w.folders, ctx) ?? '(no folders)';
    // Window registry (D20): stores only the last focus change.
    let focus = '';
    try {
      const reg = JSON.parse(fs.readFileSync(path.join(paths.windows, `${id}.json`), 'utf8'));
      const at = Date.parse(reg.focusChangedAt);
      if (typeof reg.focused === 'boolean' && !Number.isNaN(at)) focus = `  ${reg.focused ? 'focused' : 'unfocused'} since ${fmtTime(at)}`;
    } catch {
      // window closed: no registry entry
    }
    console.log(`  ${short(id)}  ${alive === true ? 'alive ' : alive === false ? 'dead  ' : '  ?   '}  ${proj.padEnd(22)}  ${(w.workspaceFile ? base(w.workspaceFile) : (w.folders.map(base).join(', ') || '-')).padEnd(34)}${focus}`);
  }

  // 3. Timeline
  const events = [];
  const marksCache = new Map();
  for (const file of listFiles(paths.timeClaude)) {
    if (!file.endsWith('.jsonl')) continue;
    const sid = path.basename(file, '.jsonl');
    for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
      const l = T.parseHistoryLine(raw);
      if (!l || l.atMs < sinceMs) continue;
      let o = {};
      try {
        o = JSON.parse(raw);
      } catch {
        // already reported
      }
      const proj = T.projectForClaude(l.windowId, l.projectDir, ctx);
      events.push({
        ms: l.atMs,
        text: `claude   ${(l.state + (o.reason ? '/' + o.reason : '')).padEnd(26)} ${proj.padEnd(22)} ses ${short(sid)} win ${short(l.windowId)}  (${o.event ?? '?'})`,
      });
    }
  }
  for (const file of listFiles(paths.timeDerived)) {
    if (!file.endsWith('.jsonl')) continue;
    const sid = path.basename(file, '.jsonl');
    for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
      const l = T.parseHistoryLine(raw);
      if (!l || l.atMs < sinceMs) continue;
      const o = JSON.parse(raw);
      const rec = records.get(sid) ?? null;
      let check = '';
      if (o.reason === 'interrupted') {
        const tr = findTranscript(sid, rec, claudeDir);
        if (!tr) check = '? no transcript to compare';
        else {
          if (!marksCache.has(tr)) marksCache.set(tr, interruptMarks(tr));
          const marks = marksCache.get(tr);
          if (marks.includes(l.atMs)) check = '✓ matches the transcript mark';
          else {
            const near = marks.slice().sort((a, b) => Math.abs(a - l.atMs) - Math.abs(b - l.atMs))[0];
            check = `✗ no mark at that time${near !== undefined ? ` (closest: ${fmtTime(near, true)})` : ''}`;
            problem(`derived\\${sid}.jsonl`, `interrupted closure at ${fmtTime(l.atMs, true)} without an equal mark in the transcript`);
          }
        }
      } else if (o.reason === 'dead') {
        const upd = Date.parse(o.updatedAt);
        const ds = liveness?.sessions[sid]?.deadSince ? Date.parse(liveness.sessions[sid].deadSince) : null;
        const hi = ds === null ? null : Math.max(upd, ds);
        const ok = l.atMs >= upd && (hi === null || l.atMs <= hi);
        check = `${ok ? '✓' : '✗'} updatedAt ${fmtTime(upd)} ≤ at ≤ deadSince ${ds === null ? '(no longer in liveness)' : fmtTime(ds)}`;
        if (!ok) problem(`derived\\${sid}.jsonl`, `dead closure at ${fmtTime(l.atMs)} outside [updatedAt, deadSince]`);
      }
      events.push({
        ms: l.atMs,
        text: `derived  ${(l.state + '/' + o.reason).padEnd(26)} ${''.padEnd(22)} ses ${short(sid)}  at ${fmtTime(l.atMs, true)}  ${check}`,
      });
    }
  }
  for (const file of listFiles(paths.timeFocus)) {
    const id = path.basename(file).split('.')[0];
    if (file.endsWith('.open.json')) {
      const o = parseOpen(fs.readFileSync(file, 'utf8'));
      if (!o) continue;
      const proj = T.projectForFocus(o.workspaceFile, o.folders, ctx) ?? '(no folders)';
      events.push({
        ms: nowMs,
        text: `focus    ${'open'.padEnd(26)} ${proj.padEnd(22)} win ${short(id)}  since ${fmtTime(o.startMs)}, lastActiveAt ${fmtTime(o.lastActiveMs)} (${fmtDur(nowMs - o.lastActiveMs)} ago)`,
      });
    } else if (file.endsWith('.jsonl')) {
      for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
        const f = T.parseFocusLine(raw);
        if (!f || f.endMs < sinceMs) continue;
        const proj = T.projectForFocus(f.workspaceFile, f.folders, ctx) ?? '(no folders)';
        events.push({
          ms: f.endMs,
          text: `focus    ${'closed'.padEnd(26)} ${proj.padEnd(22)} win ${short(id)}  ${fmtTime(f.startMs)} → ${fmtTime(f.endMs)}  (${fmtDur(f.endMs - f.startMs)})`,
        });
      }
    }
  }
  for (const e of manual?.entries ?? []) {
    const s = Date.parse(e.start);
    const end = e.end === null ? null : Date.parse(e.end);
    if ((end ?? nowMs) < sinceMs && Date.parse(e.updatedAt) < sinceMs) continue;
    const span = end === null ? `${fmtTime(s)} → (running, ${fmtDur(nowMs - s)})` : `${fmtTime(s)} → ${fmtTime(end)}  (${fmtDur(end - s)})`;
    events.push({
      ms: end ?? nowMs,
      text: `manual   ${(end === null ? 'timer' : 'entry').padEnd(26)} ${e.project.padEnd(22)} id  ${short(e.id)}  ${span}${e.note ? `  "${e.note}"` : ''}  (edited ${fmtTime(Date.parse(e.updatedAt))})`,
    });
  }
  console.log(`\n== Events since ${fmtTime(sinceMs)} ==`);
  if (!events.length) console.log('  (none)');
  for (const e of events.sort((a, b) => a.ms - b.ms)) console.log(`  ${fmtTime(e.ms).padStart(8)}  ${e.text}`);

  // 4. Attributed spans
  const logs = await T.loadTimeLogs(paths);
  for (const f of logs.unreadable) problem(rel(f), 'could not be read while computing');
  const spans = T.buildSpans(logs, ctx);
  const filterProject = (name) => !args.project || name.toLowerCase() === args.project.toLowerCase();
  const recent = spans.filter((s) => s.endMs > sinceMs && filterProject(s.project));
  console.log(`\n== Attributed spans since ${fmtTime(sinceMs)} (clipped to that instant in the sums) ==`);
  if (!recent.length) console.log('  (none)');
  for (const name of T.projectsWithTime(recent)) {
    const mine = recent.filter((s) => s.project.toLowerCase() === name.toLowerCase()).sort((a, b) => a.startMs - b.startMs);
    console.log(`  ${name}`);
    for (const s of mine) {
      console.log(`    ${s.source.padEnd(7)} ${fmtTime(s.startMs)} → ${fmtTime(s.endMs)}  (${fmtDur(s.endMs - s.startMs)})${s.endMs >= nowMs - 1000 ? '  ← until now' : ''}`);
    }
    const clip = (list) => list.map((s) => ({ startMs: Math.max(s.startMs, sinceMs), endMs: s.endMs }));
    const sum = (list) => T.union(clip(list)).reduce((a, i) => a + (i.endMs - i.startMs), 0);
    const by = (src) => sum(mine.filter((s) => s.source === src));
    const total = sum(mine);
    const parts = by('claude') + by('focus') + by('manual');
    console.log(
      `    union ${fmtDur(total)}  ·  claude ${fmtDur(by('claude'))}  ·  focus ${fmtDur(by('focus'))}  ·  manual ${fmtDur(by('manual'))}` +
        (parts > total + 999 ? `  (overlap between sources: ${fmtDur(parts - total)}, counted once)` : ''),
    );
  }

  // 5. Hours per day, like the report
  let reports = {};
  try {
    reports = fs.existsSync(paths.timeReports) ? parseReports(fs.readFileSync(paths.timeReports, 'utf8')) : {};
  } catch {
    // already reported
  }
  let csvTarget = null;
  if (args.csv) {
    const m = /^(.+)_(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})\.csv$/i.exec(path.basename(args.csv));
    csvTarget = { project: args.project ?? m?.[1], from: args.from ?? m?.[2], to: args.to ?? m?.[3] };
    if (!csvTarget.project || !csvTarget.from || !csvTarget.to) fail('--csv: could not infer project and range from the name; pass --project, --from and --to');
  }
  const names = csvTarget ? [csvTarget.project] : T.projectsWithTime(spans).filter(filterProject);
  if (args.project && !names.length) names.push(args.project);
  console.log('\n== Hours per day (like the report) ==');
  for (const name of names) {
    const lastEnd = lastEndFor(reports, name);
    const def = defaultRange(lastEnd, today);
    const from = csvTarget?.from ?? args.from ?? (args.since ? T.dayOf(sinceMs) : def.from);
    const to = csvTarget?.to ?? args.to ?? def.to;
    const model = buildReport(name, from, to, T.projectDays(spans, name, from, to));
    if (!model.rows.length && !args.project && !csvTarget) continue;
    console.log(`  ${name}  ${from} → ${to}  ·  lastEnd ${lastEnd ?? '-'} → default From ${def.from}${model.invalid ? '  (invalid range)' : ''}`);
    console.log(`    ${'day'.padEnd(10)}  ${'total'.padStart(12)}  ${'claude'.padStart(7)}  ${'focus'.padStart(7)}  ${'manual'.padStart(7)}`);
    for (const r of model.rows) {
      console.log(
        `    ${r.day}  ${formatCenti(r.total).padStart(6)} ${formatCentiHM(r.total).padStart(5)}  ${formatCenti(r.claude).padStart(7)}  ${formatCenti(r.focus).padStart(7)}  ${formatCenti(r.manual).padStart(7)}`,
      );
    }
    const t = model.totals;
    console.log(
      `    ${'total'.padEnd(10)}  ${formatCenti(t.total).padStart(6)} ${formatCentiHM(t.total).padStart(5)}  ${formatCenti(t.claude).padStart(7)}  ${formatCenti(t.focus).padStart(7)}  ${formatCenti(t.manual).padStart(7)}`,
    );
    if (csvTarget) compareCsv(args.csv, toCsv(model));
  }

  // 6. Summary
  console.log('\n== File checks ==');
  if (!problems.length && !notes.length) console.log('  ✓ no problems');
  for (const p of problems) console.log(`  ✗ ${p}`);
  for (const n of notes) console.log(`  · ${n}`);
  process.exitCode = problems.length ? 1 : 0;
}

/** Compares the exported CSV with the one the report would generate now (architecture.md 10.6). */
function compareCsv(file, expected) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch (err) {
    problem(file, `cannot read the CSV (${err.code})`);
    return;
  }
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) problem(file, 'the CSV has a BOM');
  const got = buf.toString('utf8');
  if (got === expected) {
    console.log(`    ✓ the CSV matches the current computation byte for byte`);
    return;
  }
  const a = got.split(/\r?\n/);
  const b = expected.split(/\r?\n/);
  console.log('    ✗ the CSV differs from the current computation (it may be time added after exporting):');
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) console.log(`      line ${i + 1}: CSV "${a[i] ?? ''}"  ·  now "${b[i] ?? ''}"`);
  }
  if (!got.includes('\r\n')) problem(file, 'the CSV does not use CRLF');
  problem(file, 'does not match the report computation');
}

main().catch((err) => {
  console.error(err.stack || String(err));
  process.exit(2);
});
