'use strict';
// Key faces for the Stream Deck plugin: cockpit state in, SVG out. Pure, so
// the tests can check them without a Stream Deck.
//
//   claude, codex          the 5-hour and weekly bars, colored by pace like the panel
//   claude-allow,          the same bars; the key glows while the request next in
//   codex-allow            line is from that tool, and a press allows it once
//   request                the request that has waited longest; with none, the sessions
//   allow, always, deny    light up while a request waits
//   evidence               the evidence folder of the session you typed into last and
//                          its screenshot count; a press opens it (see plugin.js)
//   report                 that session's bug report: the BUG-*.md it named last, or the
//                          newest beside the evidence folder; a press opens it
//   jira                   that report checked against the Jira rules (jira-text.js); a
//                          press copies its steps, actual and expected result
//                          When the session's latest output is test cases (casesMode),
//                          these three show the case folder, open every case file, and
//                          run its Create-Jira-Tests cmd.
//   session                one open session per key, in the panel's order: its ticket,
//                          where it stands in a few words (the digest's short line),
//                          and its status. A session keeps its key while it stays
//                          among the first ones (assignSlots).
//
// Stream Deck draws SVG with Qt's SVG Tiny renderer, so the faces use plain
// shapes and text with presentation attributes: no CSS, filters or baselines.

const fs = require('fs');
const path = require('path');

// The plugin folder is linked into Stream Deck's Plugins folder; lib/ is
// found through the link.
const ROOT = path.join(fs.realpathSync(__dirname), '..', '..');
const U = require(path.join(ROOT, 'lib', 'usage'));

const ACTIONS = ['claude', 'codex', 'request', 'allow', 'always', 'deny', 'claude-allow', 'codex-allow', 'evidence', 'report', 'jira', 'session'];
// The Stream Deck buttons share the panel's guard: a request that just
// appeared can't be answered by a press that was already on its way.
const ARM_MS = 700;

const C = {
  bg: '#000000',
  text: '#e6ebf1',
  detail: '#c5cdd6',
  dim: '#8a939e',
  faint: '#3d444d',
  track: '#262b33',
  ok: '#4c8571',
  warn: '#d8a634',
  hot: '#e5534b',
  claude: '#d97757',
  codex: '#e6ebf1',
  alert: '#ffae34',
  approve: '#2c9a5a',
  always: '#2f6fc9',
  deny: '#c4392f',
  working: '#5aa9ff',
  done: '#4fc27f',
};
const SANS = 'Segoe UI, Helvetica Neue, Arial, sans-serif';
const MONO = 'Cascadia Mono, Consolas, Menlo, monospace';
const PCT_COLOR = { ok: C.text, warn: C.warn, hot: C.hot, reset: C.faint, none: C.faint };

// ---- what the keys show ----

// state: the cockpit's /api/state, or null while the cockpit isn't running.
// armedAt(id): when that request's buttons may be pressed.
// starting: the plugin has started a cockpit server that isn't up yet.
function deckView(state, now, armedAt = () => 0, starting = false) {
  if (!state) return { connected: false, starting, request: null, count: 0, armed: false, usage: {}, sessions: {}, windows: [], evidence: null };
  const approvals = Array.isArray(state.approvals) ? state.approvals : [];
  const request = approvals[0] ?? null; // the server lists them oldest first
  const sessions = {};
  // Every session, most urgent first, with the digest's lines for it.
  const lines = state.orchestrator?.digest?.lines ?? {};
  const windows = [];
  for (const p of state.projects ?? []) {
    for (const s of p.sessions ?? []) {
      sessions[s.status] = (sessions[s.status] ?? 0) + 1;
      const key = `${s.agent}:${s.id}`;
      const ai = lines[key] ?? null;
      const look = lookOf(s, ai);
      windows.push({ key, s, ai, look, rank: rankOf(s, look) });
    }
  }
  windows.sort((a, b) => a.rank - b.rank || (b.s.lastActivityAt ?? 0) - (a.s.lastActivityAt ?? 0));
  return {
    connected: true,
    request,
    count: approvals.length,
    armed: Boolean(request) && now >= armedAt(request.id),
    usage: state.usage ?? {},
    sessions,
    windows,
    evidence: state.evidence ?? null,
  };
}

// place: for a session key, the session it shows (assignSlots).
function face(action, view, now, place = null) {
  switch (action) {
    case 'claude':
    case 'codex':
      return usageFace(action, view, now);
    case 'claude-allow':
    case 'codex-allow': {
      const provider = action.slice(0, -'-allow'.length);
      return usageFace(provider, view, now, view.request?.agent === provider);
    }
    case 'request':
      return requestFace(view, now);
    case 'allow':
    case 'always':
    case 'deny':
      return decisionFace(action, view);
    case 'evidence':
      return evidenceFace(view, now);
    case 'report':
      return reportFace(view, now);
    case 'jira':
      return jiraFace(view, now);
    case 'session':
      return sessionFace(view, place, now);
    default:
      return svg('');
  }
}

// What a press means, or why it does nothing.
function keyAction(action, view, now) {
  if (action === 'claude' || action === 'codex' || action === 'session') return { ignore: true };
  if (action === 'evidence') {
    const e = view.evidence;
    if (!view.connected) return { refuse: 'cockpit off' };
    if (!e) return { refuse: 'no session typed into yet' };
    if (casesMode(view)) return { cases: e.cases.folder };
    if (!e.folder) return { refuse: 'no evidence folder in that session yet' };
    return { open: e.folder, newest: e.newest ?? null };
  }
  if (action === 'report') {
    const r = view.evidence?.report;
    if (!view.connected) return { refuse: 'cockpit off' };
    if (!view.evidence) return { refuse: 'no session typed into yet' };
    if (casesMode(view)) {
      const c = view.evidence.cases;
      // The plugin lists the files when the key is pressed (plugin.js caseFilesIn).
      return c.count || c.xray ? { caseFiles: c.folder } : { refuse: 'no test case files in that folder yet' };
    }
    const list = latestReports(view.evidence);
    if (!list.length) return { refuse: 'no bug report in that session yet' };
    return { files: list.map((x) => x.file), file: list[0].file };
  }
  if (action === 'jira') {
    // view.jira: the plugin's check of the report (plugin.js checkReport).
    if (!view.connected) return { refuse: 'cockpit off' };
    if (casesMode(view)) {
      const c = view.evidence.cases;
      // Once jira-bulk has proved every case is in Jira, the key opens them;
      // until then it runs the cmd that creates them.
      if (casesAllInJira(view)) return { urls: view.casesTests.map((t) => t.url), cmd: c.cmd };
      return c.cmd ? { cmd: c.cmd } : { refuse: 'no Create-Jira-Tests cmd in that case folder yet' };
    }
    if (!view.evidence?.report?.file) return { refuse: 'no bug report in that session yet' };
    const j = view.jira;
    if (!j) return { refuse: 'the report could not be read' };
    if (!j.ok) return { refuse: `not copied, ${j.message}` };
    return { text: j.text, title: j.title };
  }
  const r = view.request;
  if (action === 'claude-allow' || action === 'codex-allow') {
    // One line, oldest first: only the tool whose request is next can answer.
    if (!r) return { ignore: true };
    if (r.agent !== action.slice(0, -'-allow'.length)) return { refuse: `next in line is ${r.agent}` };
    if (!view.armed) return { refuse: 'just appeared' };
    return { id: r.id, decision: 'allow' };
  }
  if (!r) return action === 'request' ? { ignore: true } : { refuse: 'nothing waiting' };
  if (!view.armed) return { refuse: 'just appeared' };
  if (action === 'always' && !r.always) return { refuse: 'only once for this one' };
  return { id: r.id, decision: action === 'request' ? 'terminal' : action };
}

// ---- usage ----

// glow: this tool's request is next in line, and a press on this key allows it.
function usageFace(provider, view, now, glow = false) {
  const name = provider === 'claude' ? 'CLAUDE' : 'CODEX';
  let body = text(72, 21, name, { size: 18, weight: 700, fill: C[provider], anchor: 'middle' });
  if (!view.connected) return svg(body + text(72, 84, view.starting ? 'starting…' : 'cockpit off', { size: 18, fill: C.dim, anchor: 'middle' }));
  const u = view.usage[provider];
  if (!u || (!u.fiveHour && !u.weekly)) body += text(72, 84, 'no data yet', { size: 18, fill: C.dim, anchor: 'middle' });
  else body += meter('5h', u.fiveHour, now, 26) + meter('wk', u.weekly, now, 82);
  // The request key's pulse, thin and still until the guard time has passed.
  if (glow) body += border(view.armed ? (Math.floor(now / 500) % 2 === 0 ? 7 : 3) : 2);
  return svg(body);
}

function border(width) {
  return `<rect x="4" y="4" width="136" height="136" rx="12" fill="none" stroke="${C.alert}" stroke-width="${width}"/>`;
}

// A key is 72 or 80 pixels wide. The label and the time to the reset stack on
// the left and the percent stands alone on the right: Stream Deck draws text
// wider than a browser does, and the three side by side ran into each other.
// The pace shows in the colors, as on the panel.
function meter(label, w, now, top) {
  const d = U.describeWindow(w, now);
  const level = d ? d.level : 'none';
  const live = Boolean(d) && level !== 'reset';
  const pct = d ? U.formatPercent(d.usedPercent) : '-';
  let s = text(9, top + 14, label, { size: 15, fill: C.dim });
  if (d) s += text(9, top + 31, level === 'reset' ? 'reset' : shortDuration(d.remainingSec), { size: 15, fill: C.detail });
  s += text(135, top + 31, pct, { size: pct.length > 3 ? 24 : 28, weight: 700, fill: PCT_COLOR[level], anchor: 'end' });
  const bar = { x: 9, y: top + 38, w: 126, h: 10 };
  s += `<rect x="${bar.x}" y="${bar.y}" width="${bar.w}" height="${bar.h}" rx="3" fill="${C.track}"/>`;
  if (live && d.usedPercent > 0) {
    const fill = Math.max(4, (bar.w * Math.min(100, d.usedPercent)) / 100);
    s += `<rect x="${bar.x}" y="${bar.y}" width="${round(fill)}" height="${bar.h}" rx="3" fill="${C[level] || C.ok}"/>`;
  }
  if (live) {
    // How much of the window has passed: left of the tick is on pace.
    const x = round(bar.x + (bar.w * d.elapsedPct) / 100);
    s += `<line x1="${x}" y1="${bar.y - 4}" x2="${x}" y2="${bar.y + bar.h + 4}" stroke="${C.text}" stroke-width="3"/>`;
  }
  return s;
}

// ---- the waiting request ----

function requestFace(view, now) {
  if (!view.connected) {
    const status = view.starting ? 'starting…' : 'not running';
    return svg(text(72, 58, 'COCKPIT', { size: 18, weight: 700, fill: C.dim, anchor: 'middle' }) + text(72, 88, status, { size: 17, fill: C.dim, anchor: 'middle' }));
  }
  const r = view.request;
  if (!r) return sessionsFace(view);
  let s = border(Math.floor(now / 500) % 2 === 0 ? 7 : 3);
  s += text(14, 32, r.agent.toUpperCase(), { size: 16, weight: 700, fill: C[r.agent] || C.text });
  if (view.count > 1) s += text(130, 32, `1/${view.count}`, { size: 16, weight: 700, fill: C.alert, anchor: 'end' });
  s += text(14, 60, fit(r.title, 11), { size: 22, weight: 700 });
  wrap(firstLine(r.detail), 13, 2).forEach((line, i) => (s += text(14, 86 + i * 21, line, { size: 17, font: MONO, fill: C.detail })));
  s += text(14, 129, fit(footer(r, now), 16), { size: 15, fill: C.dim });
  return svg(s);
}

function footer(r, now) {
  const left = Math.max(0, Math.ceil((r.expiresAt - now) / 1000));
  const time = left < 120 ? `${left}s` : shortDuration(left);
  if (r.fallback === 'after') return `terminal in ${time}`;
  if (r.fallback === 'deny') return `denied in ${time}`;
  return r.project || '';
}

const SESSION_ROWS = [
  ['needs-you', 'need you', C.alert],
  ['working', 'working', C.working],
  ['your-turn', 'your turn', C.done],
  ['interrupted', 'stopped', C.dim],
];

function sessionsFace(view) {
  let s = text(72, 27, 'SESSIONS', { size: 16, weight: 700, fill: C.dim, anchor: 'middle' });
  const rows = SESSION_ROWS.filter(([status]) => view.sessions[status] > 0).slice(0, 3);
  if (!rows.length) return svg(s + text(72, 86, 'all quiet', { size: 18, fill: C.dim, anchor: 'middle' }));
  rows.forEach(([status, label, color], i) => {
    const y = 64 + i * 31;
    s += text(16, y, String(view.sessions[status]), { size: 24, weight: 700, fill: color });
    s += text(46, y, label, { size: 18 });
  });
  return svg(s);
}

// ---- one session per key ----

// As on the panel: the live status wins where it is certain (working, waiting
// on you), and the digest says the rest (parked, done).
function lookOf(s, ai) {
  if (s.status === 'working') return 'working';
  if (s.status === 'approval' || s.status === 'needs-you') return 'you';
  if (ai) return ai.state === 'working' ? 'idle' : ai.state;
  return 'idle';
}

const LOOK_RANK = { you: 1, working: 2, idle: 3, parked: 4, done: 5 };
function rankOf(s, look) {
  if (s.status === 'approval') return -1;
  if (s.status === 'needs-you') return 0;
  if (s.status === 'quiet' && look === 'idle') return 6;
  return LOOK_RANK[look] ?? 9;
}

// Which session each session key shows, the keys in deck order. A session
// keeps its key while it stays among the first ones, so the keys don't trade
// places each time a status changes; a newcomer takes the first free key.
function assignSlots(windows, previous, count) {
  const top = windows.slice(0, count).map((w) => w.key);
  const slots = Array.from({ length: count }, (_, i) => (top.includes(previous?.[i]) ? previous[i] : null));
  for (const key of top) if (!slots.includes(key)) slots[slots.indexOf(null)] = key;
  return slots;
}

const LOOK_COLORS = { you: C.alert, working: C.working, idle: C.dim, parked: C.dim, done: C.done };
const IDLE_WORDS = { 'your-turn': 'your turn', interrupted: 'stopped', quiet: 'quiet' };
const TICKET = /\b[A-Z][A-Z0-9]{1,9}-\d{1,6}\b/;

// PROJ-757 / Writing the bug / report / working · 12m. The ticket when the
// session's name has one, else the name itself.
function sessionFace(view, key, now) {
  if (!view.connected) {
    const status = view.starting ? 'starting…' : 'cockpit off';
    return svg(text(72, 58, 'SESSION', { size: 18, weight: 700, fill: C.dim, anchor: 'middle' }) + text(72, 88, status, { size: 17, fill: C.dim, anchor: 'middle' }));
  }
  const w = key ? view.windows.find((x) => x.key === key) : null;
  if (!w) return svg(text(72, 80, 'no session', { size: 17, fill: C.dim, anchor: 'middle' }));
  const color = LOOK_COLORS[w.look] ?? C.dim;
  const name = String(w.s.title || w.s.name || w.s.project || 'Untitled').trim();
  const ticket = TICKET.exec(name)?.[0];
  const agent = C[w.s.agent] || C.text;
  let s = w.look === 'you' ? border(3) : '';
  s += ticket ? text(12, 31, fit(ticket, 10), { size: 21, weight: 700, fill: agent }) : text(12, 30, fit(name, 13), { size: 17, weight: 700, fill: agent });
  wrapWords(firstLine(shortOf(w)), 12, 3).forEach((line, i) => (s += text(12, 60 + i * 23, line, { size: 19 })));
  const since = w.s.statusSince ?? w.s.lastActivityAt;
  const age = Number.isFinite(since) ? ` · ${shortDuration((now - since) / 1000)}` : '';
  s += text(12, 132, `${statusWord(w)}${age}`, { size: 15, weight: 700, fill: color });
  return svg(s);
}

// The digest's few words when it has them, else what the panel would say.
function shortOf({ s, ai }) {
  if (s.status === 'approval') return 'Waits for your answer';
  if (ai?.short) return ai.short;
  if (ai?.line) return ai.line;
  if (s.waitingFor) return s.waitingFor;
  const recent = Array.isArray(s.recent) ? s.recent : [];
  const last = [...recent].reverse().find((r) => r.kind === 'agent') || recent[recent.length - 1];
  return last?.text || '';
}

function statusWord({ s, look }) {
  if (s.status === 'approval') return 'asks you';
  if (look === 'you') return 'needs you';
  if (look === 'idle') return IDLE_WORDS[s.status] ?? 'idle';
  return look;
}

// ---- Allow, Always, Deny ----

const DECISIONS = {
  allow: { label: 'ALLOW', color: C.approve, glyph: (c) => polyline('42,74 62,94 102,52', c) },
  // Two lines under it (what, and where it applies), so it sits higher.
  always: { label: 'ALWAYS', color: C.always, glyph: (c) => polyline('28,64 44,80 72,46', c, 9) + polyline('60,68 72,80 114,36', c, 9) },
  deny: { label: 'DENY', color: C.deny, glyph: (c) => polyline('48,50 96,98', c) + polyline('96,50 48,98', c) },
};

function decisionFace(kind, view) {
  const spec = DECISIONS[kind];
  const r = view.connected ? view.request : null;
  const live = Boolean(r) && (kind !== 'always' || Boolean(r.always));
  if (!live) {
    // Nothing to answer: the key stays dark, with its job written on it.
    const why = kind === 'always' && r ? text(72, 138, 'once only', { size: 13, fill: C.dim, anchor: 'middle' }) : '';
    return svg(spec.glyph(C.faint) + text(72, kind === 'always' ? 108 : 120, spec.label, { size: 20, weight: 700, fill: C.faint, anchor: 'middle' }) + why);
  }
  // Lit, but faded until the guard time has passed.
  let s = `<rect width="144" height="144" fill="${spec.color}"${view.armed ? '' : ' fill-opacity="0.4"'}/>` + spec.glyph('#ffffff');
  if (kind === 'always') {
    // "git init *" / "project": what gets remembered, and for how long.
    s += text(72, 108, spec.label, { size: 21, weight: 700, fill: '#ffffff', anchor: 'middle' });
    s += text(72, 125, fit(r.always.short || r.always.what, 17), { size: 14, fill: '#ffffff', anchor: 'middle' });
    s += text(72, 140, fit(String(r.always.where).replace(/\bthis /g, ''), 19), { size: 12, fill: '#d2e1f6', anchor: 'middle' });
    return svg(s);
  }
  s += text(72, 120, spec.label, { size: 21, weight: 700, fill: '#ffffff', anchor: 'middle' });
  if (kind === 'allow') s += text(72, 138, 'once', { size: 13, fill: '#ffffff', anchor: 'middle' });
  return svg(s);
}

// ---- the evidence folder ----

// CLAUDE / PROJ-480 / 39 shots / last 2m ago. The ticket is the folder's own
// name when its path has none ("checkout", "api-v2").
function evidenceFace(view, now) {
  const head = (label) => text(72, 58, label, { size: 18, weight: 700, fill: C.dim, anchor: 'middle' });
  if (!view.connected) return svg(head('EVIDENCE') + text(72, 88, view.starting ? 'starting…' : 'cockpit off', { size: 17, fill: C.dim, anchor: 'middle' }));
  const e = view.evidence;
  if (!e) return svg(head('EVIDENCE') + text(72, 88, 'no session', { size: 17, fill: C.dim, anchor: 'middle' }));
  if (casesMode(view)) return caseFolderFace(e, now);
  let s = text(14, 32, String(e.agent).toUpperCase(), { size: 16, weight: 700, fill: C[e.agent] || C.text });
  s += FOLDER;
  if (!e.folder) {
    // Which session it follows, by the name you gave it: every QA session
    // shares one project folder, so the project says nothing.
    twoLines(String(e.name || e.project || ''), 12).forEach((line, i) => (s += text(14, 60 + i * 21, line, { size: 17, weight: 700 })));
    s += text(14, 110, 'no evidence', { size: 16, fill: C.dim });
    s += text(14, 129, 'folder yet', { size: 16, fill: C.dim });
    return svg(s);
  }
  const label = String(e.label ?? '');
  // 24 px: Stream Deck draws text wider than a browser, and PROJ-480 at 26 met the edge.
  if (label.length <= 8) s += text(14, 72, label, { size: 24, weight: 700 });
  else twoLines(label, 12).forEach((line, i) => (s += text(14, 62 + i * 22, line, { size: 19, weight: 700 })));
  s += text(14, 106, e.images === 1 ? '1 shot' : `${e.images} shots`, { size: 18, fill: e.images ? C.detail : C.dim });
  if (Number.isFinite(e.newestAt)) s += text(14, 130, `last ${shortDuration((now - e.newestAt) / 1000)} ago`, { size: 15, fill: C.dim });
  return svg(s);
}

// ---- the bug report ----

// The session's latest output was test cases, not a bug report: the bottom
// row turns to them. Evidence shows the case folder, Bug report opens every
// case file at once, Copy for Jira runs the Create-Jira-Tests cmd.
function casesMode(view) {
  return view.evidence?.mode === 'cases' && Boolean(view.evidence.cases);
}

// view.casesTests: the cases jira-bulk proved are in Jira (plugin.js createdTests).
function casesAllInJira(view) {
  const c = view.evidence?.cases;
  const n = view.casesTests?.length ?? 0;
  return Boolean(c?.cmd) && c.count > 0 && n >= c.count;
}

const FOLDER = `<path d="M104 17h9l3 4h14v14h-26z" fill="none" stroke="${C.dim}" stroke-width="2.5" stroke-linejoin="round"/>`;

// Test case mode, on the Evidence key: CLAUDE / PROJ-480 / 15 test cases / edited 2m ago
function caseFolderFace(e, now) {
  let s = text(14, 32, String(e.agent).toUpperCase(), { size: 16, weight: 700, fill: C[e.agent] || C.text }) + FOLDER;
  const c = e.cases;
  s += text(14, 62, fit(c.ticket || e.label || 'TESTS', 10), { size: 20, weight: 700 });
  s += text(14, 90, c.count === 1 ? '1 test case' : `${c.count} test cases`, { size: 17, fill: c.count ? C.detail : C.dim });
  if (Number.isFinite(c.at)) s += text(14, 137, `edited ${shortDuration((now - c.at) / 1000)} ago`, { size: 13, fill: C.dim });
  return svg(s);
}

// Test case mode, on the Bug report key: CLAUDE / PROJ-480 / open all 15 / in Sublime.
// view.editor: where the plugin opens the files (openFilesInEditor).
function caseFilesFace(view, now) {
  const e = view.evidence;
  const c = e.cases;
  let s = text(14, 32, String(e.agent).toUpperCase(), { size: 16, weight: 700, fill: C[e.agent] || C.text });
  // Two pages, one behind the other.
  s += `<path d="M105 33V12h15" fill="none" stroke="${C.dim}" stroke-width="2.5" stroke-linejoin="round"/>`;
  s += `<path d="M111 17h11l7 7v15h-18z" fill="none" stroke="${C.dim}" stroke-width="2.5" stroke-linejoin="round"/>`;
  s += text(14, 62, fit(c.ticket || e.label || 'TESTS', 10), { size: 20, weight: 700 });
  s += text(14, 90, c.count ? `open all ${c.count}` : 'no cases yet', { size: 17, fill: c.count ? C.detail : C.dim });
  s += text(14, 113, `in ${view.editor || 'your editor'}`, { size: 15, fill: C.dim });
  if (Number.isFinite(c.at)) s += text(14, 137, `edited ${shortDuration((now - c.at) / 1000)} ago`, { size: 13, fill: C.dim });
  return svg(s);
}

// The bug reports a press opens: every one of the session's latest output
// (evidence.reports), else the one it named last.
function latestReports(e) {
  if (e?.reports?.length) return e.reports;
  return e?.report?.file ? [e.report] : [];
}

// One report: CLAUDE / WEB-8685 / "due date changing the start date repeats…" /
// edited 5m ago. Several: CLAUDE / WEB-9544 / open 2 bugs / in Sublime.
function reportFace(view, now) {
  const head = (label) => text(72, 58, label, { size: 18, weight: 700, fill: C.dim, anchor: 'middle' });
  if (!view.connected) return svg(head('BUG REPORT') + text(72, 88, view.starting ? 'starting…' : 'cockpit off', { size: 17, fill: C.dim, anchor: 'middle' }));
  const e = view.evidence;
  if (!e) return svg(head('BUG REPORT') + text(72, 88, 'no session', { size: 17, fill: C.dim, anchor: 'middle' }));
  if (casesMode(view)) return caseFilesFace(view, now);
  let s = text(14, 32, String(e.agent).toUpperCase(), { size: 16, weight: 700, fill: C[e.agent] || C.text });
  const list = latestReports(e);
  if (list.length > 1) {
    // Two pages, one behind the other.
    s += `<path d="M105 33V12h15" fill="none" stroke="${C.dim}" stroke-width="2.5" stroke-linejoin="round"/>`;
    s += `<path d="M111 17h11l7 7v15h-18z" fill="none" stroke="${C.dim}" stroke-width="2.5" stroke-linejoin="round"/>`;
    const newest = Math.max(...list.map((x) => x.at ?? 0));
    s += text(14, 62, fit(list[0].ticket || e.label || 'BUGS', 10), { size: 20, weight: 700 });
    s += text(14, 90, `open ${list.length} bugs`, { size: 17, fill: C.detail });
    s += text(14, 113, `in ${view.editor || 'your editor'}`, { size: 15, fill: C.dim });
    if (newest) s += text(14, 137, `edited ${shortDuration((now - newest) / 1000)} ago`, { size: 13, fill: C.dim });
    return svg(s);
  }
  // A page with its corner folded.
  s += `<path d="M110 14h12l8 8v16h-20z" fill="none" stroke="${C.dim}" stroke-width="2.5" stroke-linejoin="round"/>`;
  const r = list[0];
  if (!r) {
    twoLines(String(e.name || e.project || ''), 12).forEach((line, i) => (s += text(14, 60 + i * 21, line, { size: 17, weight: 700 })));
    s += text(14, 110, 'no bug', { size: 16, fill: C.dim });
    s += text(14, 129, 'report yet', { size: 16, fill: C.dim });
    return svg(s);
  }
  s += text(14, 60, fit(r.ticket || e.label || 'BUG', 10), { size: 20, weight: 700 });
  wrapWords(String(r.title ?? ''), 15, 3).forEach((line, i) => (s += text(14, 83 + i * 17, line, { size: 14, fill: C.detail })));
  if (Number.isFinite(r.at)) s += text(14, 137, `edited ${shortDuration((now - r.at) / 1000)} ago`, { size: 13, fill: C.dim });
  return svg(s);
}

// ---- copy for Jira ----

// CLAUDE / COPY / WEB-8685 / ready (green), or what to fix first (amber).
// For a few seconds after a press: copied, or why not (view.jiraFlash).
function jiraFace(view, now) {
  const head = (label) => text(72, 58, label, { size: 18, weight: 700, fill: C.dim, anchor: 'middle' });
  if (!view.connected) return svg(head('FOR JIRA') + text(72, 88, view.starting ? 'starting…' : 'cockpit off', { size: 17, fill: C.dim, anchor: 'middle' }));
  const e = view.evidence;
  if (!e) return svg(head('FOR JIRA') + text(72, 88, 'no session', { size: 17, fill: C.dim, anchor: 'middle' }));
  if (casesMode(view)) return testsCmdFace(view, now);
  let s = text(14, 32, String(e.agent).toUpperCase(), { size: 16, weight: 700, fill: C[e.agent] || C.text });
  // A clipboard.
  s += `<rect x="108" y="16" width="22" height="24" rx="3" fill="none" stroke="${C.dim}" stroke-width="2.5"/><rect x="113" y="12" width="12" height="7" rx="2" fill="${C.dim}"/>`;
  if (!e.report) {
    twoLines(String(e.name || e.project || ''), 12).forEach((line, i) => (s += text(14, 60 + i * 21, line, { size: 17, weight: 700 })));
    s += text(14, 110, 'no bug', { size: 16, fill: C.dim });
    s += text(14, 129, 'report yet', { size: 16, fill: C.dim });
    return svg(s);
  }
  const flash = view.jiraFlash && now < view.jiraFlash.until ? view.jiraFlash : null;
  s += text(14, 66, 'COPY', { size: 24, weight: 700 });
  s += text(14, 88, fit(e.report.ticket || e.label || 'for Jira', 12), { size: 16, fill: C.detail });
  const j = view.jira;
  if (flash) {
    wrapWords(flash.text, 15, 2).forEach((line, i) => (s += text(14, 114 + i * 18, line, { size: 15, weight: 700, fill: flash.ok ? C.done : C.hot })));
  } else if (!j) {
    s += text(14, 118, 'unreadable', { size: 15, fill: C.hot });
  } else if (j.ok) {
    s += text(14, 118, 'ready', { size: 16, weight: 700, fill: C.done });
  } else {
    wrapWords(`fix ${j.short}`, 15, 2).forEach((line, i) => (s += text(14, 114 + i * 18, line, { size: 15, fill: C.warn })));
  }
  return svg(s);
}

// Two faces, by what a press does. Cases still to create: CLAUDE / TESTS /
// PROJ-480 / cmd ready (or 12 of 15 in Jira), and a press runs the
// Create-Jira-Tests cmd, which checks Jira first and creates nothing until you
// type CREATE and the count. Every case proved in Jira: CLAUDE / JIRA /
// PROJ-480 / open 15 Tests, and a press opens them.
function testsCmdFace(view, now) {
  const e = view.evidence;
  const c = e.cases;
  const all = casesAllInJira(view);
  let s = text(14, 32, String(e.agent).toUpperCase(), { size: 16, weight: 700, fill: C[e.agent] || C.text });
  if (all) {
    // A browser window with its tab.
    s += `<rect x="104" y="15" width="28" height="22" rx="3" fill="none" stroke="${C.dim}" stroke-width="2.5"/><line x1="104" y1="22" x2="132" y2="22" stroke="${C.dim}" stroke-width="2.5"/>`;
  } else {
    // An arrow going up into a tray: send to Jira.
    s += `<polyline points="108,30 108,38 130,38 130,30" fill="none" stroke="${C.dim}" stroke-width="2.5" stroke-linejoin="round"/>`;
    s += `<polyline points="113,20 119,13 125,20" fill="none" stroke="${C.dim}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/><line x1="119" y1="14" x2="119" y2="31" stroke="${C.dim}" stroke-width="2.5"/>`;
  }
  s += text(14, 66, all ? 'JIRA' : 'TESTS', { size: 24, weight: 700 });
  s += text(14, 88, fit(c.ticket || e.label || 'to Jira', 12), { size: 16, fill: C.detail });
  const flash = view.jiraFlash && now < view.jiraFlash.until ? view.jiraFlash : null;
  const inJira = view.casesTests?.length ?? 0;
  if (flash) wrapWords(flash.text, 15, 2).forEach((line, i) => (s += text(14, 114 + i * 18, line, { size: 15, weight: 700, fill: flash.ok ? C.done : C.hot })));
  else if (!c.cmd) wrapWords('no tests cmd yet', 15, 2).forEach((line, i) => (s += text(14, 114 + i * 18, line, { size: 15, fill: C.warn })));
  else if (all) s += text(14, 118, `open ${inJira} Test${inJira === 1 ? '' : 's'}`, { size: 16, weight: 700, fill: C.done });
  // Run before, some still missing: the cmd creates only those.
  else if (inJira) s += text(14, 118, `${inJira} of ${c.count} in Jira`, { size: 15, weight: 700, fill: C.warn });
  else s += text(14, 118, 'cmd ready', { size: 16, weight: 700, fill: C.done });
  return svg(s);
}

// Whole words over at most `lines` lines; the last ends in … when there is
// more, after a whole word too ("starting…", not "starting withi…").
function wrapWords(s, max, lines) {
  const out = [];
  let line = '';
  const more = (l) => (l.length < max ? `${l}…` : `${l.replace(/\s+\S*$/, '')}…`);
  for (const word of s.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (next.length <= max) {
      line = next;
      continue;
    }
    if (line) out.push(line);
    line = word;
    if (out.length === lines) {
      out[lines - 1] = more(out[lines - 1]);
      return out.map((l) => fit(l, max));
    }
  }
  if (line) out.push(line);
  return out.map((l) => fit(l, max));
}

// ---- SVG ----

function svg(body, bg = C.bg) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144"><rect width="144" height="144" fill="${bg}"/>${body}</svg>`;
}

// setImage takes SVG as a URL-encoded data URL.
function dataUrl(image) {
  return `data:image/svg+xml,${encodeURIComponent(image)}`;
}

function text(x, y, value, { size = 18, weight = 400, fill = C.text, anchor = 'start', font = SANS } = {}) {
  return `<text x="${x}" y="${y}" font-family="${font}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${esc(value)}</text>`;
}

function polyline(points, color, width = 11) {
  return `<polyline points="${points}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

function fit(s, max) {
  s = String(s ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function firstLine(s) {
  return (String(s ?? '').split('\n').find((l) => l.trim()) ?? '').trim();
}

// Hard wrap at max characters; the last line ends in … when there is more.
function wrap(s, max, lines) {
  const out = [];
  let rest = s;
  while (rest && out.length < lines) {
    out.push(rest.slice(0, max));
    rest = rest.slice(max);
  }
  if (rest && out.length) out[out.length - 1] = `${out[out.length - 1].slice(0, max - 1)}…`;
  return out;
}

// A folder name over two lines, broken after a dash where one fits:
// "prod-smoke-" / "2026-09-09" rather than "prod-smoke-2" / "026-09-09".
function twoLines(s, max) {
  const cut = Math.max(s.lastIndexOf('-', max - 1), s.lastIndexOf('_', max - 1), s.lastIndexOf(' ', max - 1));
  if (cut <= 0) return wrap(s, max, 2);
  return [s.slice(0, cut + 1).trim(), fit(s.slice(cut + 1).trim(), max)];
}

function round(n) {
  return Math.round(n * 10) / 10;
}

// Four characters at most: <1m, 45m, 2h04, 13h, 3d4h.
function shortDuration(sec) {
  const min = Math.floor(Math.max(0, sec) / 60);
  if (min < 1) return '<1m';
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  if (h < 10) return `${h}h${String(min % 60).padStart(2, '0')}`;
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d${h % 24}h`;
}

module.exports = { ACTIONS, ARM_MS, deckView, face, keyAction, assignSlots, casesMode, dataUrl };
