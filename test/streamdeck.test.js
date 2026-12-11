'use strict';
// The Stream Deck plugin's keys, its parsing of what Stream Deck and the
// cockpit send, and the generated files it ships with.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const DIR = path.join(__dirname, '..', 'streamdeck', 'io.github.paulwagnero.claude-codex-cockpit.sdPlugin');
const keys = require(path.join(DIR, 'keys'));
const { sseParser, parseArgs, actionName, caseFilesIn, createdTests, readCsv } = require(path.join(DIR, 'plugin'));
const { tempDir } = require('./helpers');
const make = require('../scripts/make-streamdeck');
const manifest = require(path.join(DIR, 'manifest.json'));

const now = Date.UTC(2026, 9, 3, 12);
const sec = (s) => now / 1000 + s;
const state = (over = {}) => ({ approvals: [], projects: [], usage: {}, ...over });
const request = (over = {}) => ({
  id: 'r1',
  agent: 'claude',
  project: 'shop',
  title: 'Bash',
  detail: 'npm test',
  fallback: 'race',
  createdAt: now,
  expiresAt: now + 60_000,
  always: { what: 'Bash(npm test:*)', short: 'npm test:*', where: 'this project' },
  ...over,
});
const face = (action, s, armedAt) => keys.face(action, keys.deckView(s, now, armedAt), now);

test('usage keys: percent, time to the reset and the pace color, as on the panel', () => {
  const usage = {
    claude: {
      fiveHour: { usedPercent: 42, resetsAt: sec(2 * 3600 + 240), windowSeconds: 5 * 3600 },
      weekly: { usedPercent: 90, resetsAt: sec(6 * 86400), windowSeconds: 7 * 86400 },
    },
  };
  const svg = face('claude', state({ usage }));
  assert.match(svg, />CLAUDE</);
  assert.match(svg, />42%</);
  assert.match(svg, />2h04</);
  assert.match(svg, />90%</);
  assert.match(svg, /fill="#e5534b"/, '90% used on the first day of the week is hot');
});

test('usage keys say when there is nothing to show, and why', () => {
  assert.match(face('codex', state()), />no data yet</);
  assert.match(face('codex', null), />cockpit off</);
  const starting = keys.deckView(null, now, undefined, true);
  assert.match(keys.face('codex', starting, now), />starting…</, 'the plugin started a server that is not up yet');
  assert.match(keys.face('request', starting, now), />starting…</);
});

test('the request key shows the oldest request; with none, the sessions', () => {
  const svg = face('request', state({ approvals: [request(), request({ id: 'r2', agent: 'codex' })] }));
  assert.match(svg, />CLAUDE</);
  assert.match(svg, />1\/2</);
  assert.match(svg, />npm test</);
  const idle = face('request', state({ projects: [{ sessions: [{ status: 'working' }, { status: 'working' }, { status: 'your-turn' }] }] }));
  assert.match(idle, />2<\/text><text[^>]*>working</);
  assert.match(idle, />your turn</);
  assert.match(face('request', null), />not running</);
});

test('a Codex request counts down to its terminal prompt', () => {
  assert.match(face('request', state({ approvals: [request({ agent: 'codex', fallback: 'after', expiresAt: now + 42_000 })] })), />terminal in 42s</);
});

test('Allow, Always and Deny light up only with something to answer, faded while arming', () => {
  for (const k of ['allow', 'always', 'deny']) assert.doesNotMatch(face(k, state()), /fill="#ffffff"/, k);
  assert.match(face('allow', state({ approvals: [request()] }), () => now + 500), /fill-opacity="0.4"/);
  assert.doesNotMatch(face('allow', state({ approvals: [request()] })), /fill-opacity/);
  const always = face('always', state({ approvals: [request()] }));
  assert.match(always, />npm test:\*</, 'Always says what it remembers');
  assert.match(always, />project</, 'and where it applies');
  assert.match(face('always', state({ approvals: [request({ always: null })] })), />once only</);
});

test('a press answers the oldest request, once it is armed', () => {
  const view = (s, armedAt) => keys.deckView(s, now, armedAt);
  const armed = view(state({ approvals: [request(), request({ id: 'r2' })] }));
  assert.deepEqual(keys.keyAction('allow', armed, now), { id: 'r1', decision: 'allow' });
  assert.deepEqual(keys.keyAction('always', armed, now), { id: 'r1', decision: 'always' });
  assert.deepEqual(keys.keyAction('deny', armed, now), { id: 'r1', decision: 'deny' });
  assert.deepEqual(keys.keyAction('request', armed, now), { id: 'r1', decision: 'terminal' });
  assert.ok(keys.keyAction('allow', view(state({ approvals: [request()] }), () => now + 1), now).refuse, 'not before the guard time');
  assert.ok(keys.keyAction('always', view(state({ approvals: [request({ always: null })] })), now).refuse);
  assert.ok(keys.keyAction('deny', view(state()), now).refuse, 'nothing to answer');
  assert.ok(keys.keyAction('claude', armed, now).ignore);
  assert.ok(keys.keyAction('request', view(state()), now).ignore);
  assert.ok(keys.keyAction('allow', view(null), now).refuse);
});

test('text from a request is escaped, not markup', () => {
  const svg = face('request', state({ approvals: [request({ title: '<b>&', detail: 'echo "<x>"' })] }));
  assert.match(svg, /&lt;b&gt;&amp;/);
  assert.doesNotMatch(svg, /<b>/);
});

// ---- session keys ----

const win = (over = {}) => ({
  agent: 'claude',
  id: 's1',
  title: 'PROJ-757 Checkout page rework',
  status: 'working',
  statusSince: now - 12 * 60_000,
  lastActivityAt: now - 60_000,
  recent: [],
  ...over,
});
const desk = (sessions, lines = {}) => state({ projects: [{ key: 'qa', sessions }], orchestrator: { digest: { lines } } });
const sessionKey = (s, place) => keys.face('session', keys.deckView(s, now), now, place);

test('a session key: its ticket, where it stands in a few words, and its status', () => {
  const lines = { 'claude:s1': { state: 'working', line: 'Drafting the report on the missing table rows', short: 'Writing the bug report' } };
  const svg = sessionKey(desk([win()], lines), 'claude:s1');
  assert.match(svg, /fill="#d97757"[^>]*>PROJ-757</, 'the ticket, in the color of its tool');
  assert.match(svg, />Writing the<\/text>.*>bug report</, 'the short line, over whole words');
  assert.doesNotMatch(svg, /Drafting/, 'the longer panel line stays on the panel');
  assert.match(svg, /fill="#5aa9ff"[^>]*>working · 12m</);
  assert.doesNotMatch(svg, /stroke="#ffae34"/, 'no frame while it works');

  const named = sessionKey(desk([win({ title: 'Post-vacation status check', status: 'your-turn' })]), 'claude:s1');
  assert.match(named, />Post-vacatio…</, 'no ticket: the name itself');
  assert.match(named, />your turn · 12m</);
});

test('a session waiting on you is framed, and says so', () => {
  const asks = sessionKey(desk([win({ status: 'approval' })], { 'claude:s1': { state: 'working', line: 'Busy', short: 'Running the tests' } }), 'claude:s1');
  assert.match(asks, /stroke="#ffae34"/);
  assert.match(asks, />Waits for<\/text>.*>your answer</, 'a request beats the digest line');
  assert.match(asks, />asks you · 12m</);
  const digest = sessionKey(desk([win({ status: 'your-turn' })], { 'claude:s1': { state: 'you', line: 'Waits for your sign-in', short: 'Waits for your sign-in' } }), 'claude:s1');
  assert.match(digest, /stroke="#ffae34"/, 'the digest says it waits on you');
  assert.match(digest, />needs you · 12m</);
  const done = sessionKey(desk([win({ status: 'your-turn' })], { 'claude:s1': { state: 'done', line: 'Posted', short: 'All three posted' } }), 'claude:s1');
  assert.match(done, /fill="#4fc27f"[^>]*>done · 12m</);
});

test('without the digest, a session key says what the panel would', () => {
  const waiting = sessionKey(desk([win({ status: 'needs-you', waitingFor: 'input needed' })]), 'claude:s1');
  assert.match(waiting, />input needed</);
  const recent = [
    { kind: 'agent', text: 'Two of three checks pass' },
    { kind: 'tool', text: 'Bash npm test' },
  ];
  assert.match(sessionKey(desk([win({ recent })]), 'claude:s1'), />Two of three<\/text>.*>checks pass</, 'its last words, not its last tool');
  assert.match(sessionKey(desk([win({ title: 'x <b>&' })], { 'claude:s1': { state: 'working', line: '', short: '"<i>"' } }), 'claude:s1'), /&quot;&lt;i&gt;&quot;/, 'escaped, not markup');
});

test('session keys say when there is no session for them, or no cockpit', () => {
  assert.match(sessionKey(desk([win()]), null), />no session</);
  assert.match(sessionKey(desk([win()]), 'claude:gone'), />no session</);
  assert.match(sessionKey(null, 'claude:s1'), />cockpit off</);
  assert.match(keys.face('session', keys.deckView(null, now, undefined, true), now, null), />starting…</);
  assert.ok(keys.keyAction('session', keys.deckView(desk([win()]), now), now).ignore, 'a press does nothing');
});

test('sessions line up as on the panel: waiting on you, working, then the rest', () => {
  const sessions = [
    win({ id: 'idle', status: 'your-turn', lastActivityAt: now - 1000 }),
    win({ id: 'quiet', status: 'quiet', lastActivityAt: now }),
    win({ id: 'busy', status: 'working', lastActivityAt: now - 5000 }),
    win({ id: 'busier', status: 'working', lastActivityAt: now - 10 }),
    win({ id: 'asks', status: 'approval', lastActivityAt: now - 99_000 }),
    win({ id: 'parked', status: 'your-turn', lastActivityAt: now }),
  ];
  const lines = { 'claude:parked': { state: 'parked', line: 'Until Monday', short: 'Until Monday' } };
  const order = keys.deckView(desk(sessions, lines), now).windows.map((w) => w.s.id);
  assert.deepEqual(order, ['asks', 'busier', 'busy', 'idle', 'parked', 'quiet']);
});

test('a session keeps its key while it stays among the first ones; a newcomer takes the first free key', () => {
  const ws = (...ids) => ids.map((key) => ({ key }));
  let slots = keys.assignSlots(ws('a', 'b', 'c'), [], 5);
  assert.deepEqual(slots, ['a', 'b', 'c', null, null]);
  slots = keys.assignSlots(ws('c', 'a', 'b'), slots, 5);
  assert.deepEqual(slots, ['a', 'b', 'c', null, null], 'a status change does not move them');
  slots = keys.assignSlots(ws('d', 'c', 'b'), slots, 5);
  assert.deepEqual(slots, ['d', 'b', 'c', null, null], 'a closed session frees its key for the next');
  slots = keys.assignSlots(ws('f', 'e', 'd', 'c', 'b', 'a'), slots, 3);
  assert.deepEqual(slots, ['d', 'f', 'e'], 'fewer keys: the first ones by the panel order');
  assert.deepEqual(keys.assignSlots([], slots, 2), [null, null]);
});

test('sseParser reads events split across chunks and skips heartbeats', () => {
  const got = [];
  const parse = sseParser((event, data) => got.push([event, data]));
  parse('retry: 2000\n\nevent: state\ndata: {"a"');
  parse(':1}\n\n: ping\n\nevent: state\ndata: {}\n\n');
  assert.deepEqual(got, [
    ['state', '{"a":1}'],
    ['state', '{}'],
  ]);
});

test('parseArgs reads what Stream Deck passes the plugin', () => {
  assert.deepEqual(parseArgs(['-port', '28196', '-pluginUUID', 'abc', '-registerEvent', 'registerPlugin', '-info', '{"devices":[]}']), {
    port: '28196',
    pluginUUID: 'abc',
    registerEvent: 'registerPlugin',
    info: { devices: [] },
  });
});

test('the manifest, the Mini layout and the key images agree', () => {
  assert.deepEqual(
    manifest.Actions.map((a) => a.UUID),
    keys.ACTIONS.map((a) => `${manifest.UUID}.${a}`),
  );
  assert.deepEqual(
    make.PROFILES.map((p) => p.file),
    manifest.Profiles.map((p) => p.Name),
  );
  const used = new Set([...make.PROFILES.flatMap((p) => Object.values(p.layout)), ...make.OPTIONAL]);
  assert.deepEqual([...used].sort(), [...keys.ACTIONS].sort(), 'every action is on some profile, or one you place yourself');
  for (const a of manifest.Actions) {
    assert.ok(fs.existsSync(path.join(DIR, `${a.Icon}.svg`)), a.Icon);
    assert.ok(fs.existsSync(path.join(DIR, `${a.States[0].Image}.svg`)), a.States[0].Image);
    assert.equal(actionName(a.UUID), a.UUID.split('.').pop());
  }
  assert.ok(fs.existsSync(path.join(DIR, `${manifest.Icon}.png`)) && fs.existsSync(path.join(DIR, `${manifest.Icon}@2x.png`)));
  assert.equal(actionName('com.someone.else.allow'), null);
  assert.equal(manifest.Profiles[0].DeviceType, 1, 'Stream Deck Mini');
});

test('the generated files are up to date (npm run streamdeck)', () => {
  for (const action of keys.ACTIONS) assert.equal(fs.readFileSync(make.keyImageFile(action), 'utf8'), make.keyImage(action), action);
  for (const p of make.PROFILES) assert.ok(fs.readFileSync(make.profileFile(p)).equals(make.profileZip(p)), p.file);
});

test('each profile unzips to its keys on a Mini', () => {
  for (const p of make.PROFILES) {
    const profile = JSON.parse(unzip(make.profileZip(p))[`${p.id}.sdProfile/manifest.json`]);
    assert.equal(profile.DeviceModel, '20GAI9901');
    assert.equal(profile.Name, p.name);
    assert.deepEqual(Object.keys(profile.Actions).sort(), Object.keys(p.layout).sort());
    for (const [pos, action] of Object.entries(p.layout)) assert.equal(profile.Actions[pos].UUID, `${manifest.UUID}.${action}`, pos);
  }
  assert.deepEqual(Object.keys(make.PROFILES[1].layout), ['0,0', '1,0', '2,0'], 'the top-row profile leaves the bottom row free');
});

test('top row: the usage key of the tool next in line glows, and a press allows once', () => {
  const claudeFirst = state({ approvals: [request(), request({ id: 'r2', agent: 'codex' })] });
  assert.match(face('claude-allow', claudeFirst), /stroke="#ffae34"/, 'Claude is next: its key glows');
  assert.doesNotMatch(face('codex-allow', claudeFirst), /stroke="#ffae34"/, 'Codex waits its turn');
  assert.doesNotMatch(face('claude-allow', state()), /stroke="#ffae34"/);
  assert.match(face('claude-allow', claudeFirst), />42%|>CLAUDE</, 'it still shows the usage');
  const view = keys.deckView(claudeFirst, now);
  assert.deepEqual(keys.keyAction('claude-allow', view, now), { id: 'r1', decision: 'allow' });
  assert.ok(keys.keyAction('codex-allow', view, now).refuse, 'not its turn');
  assert.ok(keys.keyAction('claude-allow', keys.deckView(state(), now), now).ignore, 'nothing waits: just a usage key');
  assert.ok(keys.keyAction('claude-allow', keys.deckView(claudeFirst, now, () => now + 1), now).refuse, 'same guard time');
  assert.match(face('claude-allow', claudeFirst, () => now + 1), /stroke-width="2"/, 'thin and still while arming');
});

const evidence = (over = {}) => ({
  agent: 'claude',
  sessionId: 's1',
  project: 'qa',
  title: '',
  promptAt: now,
  folder: path.join('qa', 'PROJ-480-checkout', 'evidence'),
  label: 'PROJ-480',
  images: 39,
  newest: path.join('qa', 'PROJ-480-checkout', 'evidence', '39-error.png'),
  newestAt: now - 120_000,
  ...over,
});

test('the Evidence key shows the folder of the session you typed into last, and a press opens it', () => {
  const svg = face('evidence', state({ evidence: evidence() }));
  assert.match(svg, />CLAUDE</);
  assert.match(svg, />PROJ-480</);
  assert.match(svg, />39 shots</);
  assert.match(svg, />last 2m ago</);
  assert.deepEqual(keys.keyAction('evidence', keys.deckView(state({ evidence: evidence() }), now), now), {
    open: evidence().folder,
    newest: evidence().newest,
  });
  const long = face('evidence', state({ evidence: evidence({ label: 'prod-smoke-2026-09-09' }) }));
  assert.match(long, />prod-smoke-</, 'a long folder name breaks after a dash');
  assert.match(long, />2026-09-09</);
  assert.match(face('evidence', state({ evidence: evidence({ images: 1 }) })), />1 shot</);
  assert.doesNotMatch(face('evidence', state({ evidence: evidence({ images: 0, newest: null, newestAt: null }) })), /last /);
});

test('the Evidence key says why a press would do nothing, and refuses it', () => {
  const noFolder = evidence({ agent: 'codex', name: 'Stream Deck Custom Actions', folder: null, label: undefined, images: undefined, newest: undefined, newestAt: undefined });
  assert.match(face('evidence', null), />cockpit off</);
  assert.match(face('evidence', state()), />no session</);
  assert.match(face('evidence', state({ evidence: noFolder })), />CODEX</);
  assert.match(face('evidence', state({ evidence: noFolder })), />Stream Deck</, 'the session it follows, by your name for it');
  assert.match(face('evidence', state({ evidence: noFolder })), />no evidence</);
  for (const s of [null, state(), state({ evidence: noFolder })]) assert.ok(keys.keyAction('evidence', keys.deckView(s, now), now).refuse);
});

test('several bug reports in the latest output: the key opens them all', () => {
  const r = (n) => ({ file: path.join('qa', `BUG-${n}.md`), title: n, ticket: 'WEB-9544', at: now - 60_000 });
  const v = (reports) => ({ ...keys.deckView(state({ evidence: evidence({ report: r('two'), reports }) }), now), jira: null, editor: 'Sublime' });
  const both = v([r('one'), r('two')]);
  assert.match(keys.face('report', both, now), />open 2 bugs</);
  assert.match(keys.face('report', both, now), />in Sublime</);
  assert.match(keys.face('report', both, now), />WEB-9544</);
  assert.deepEqual(keys.keyAction('report', both, now), { files: [r('one').file, r('two').file], file: r('one').file });
  assert.match(keys.face('report', v([r('one')]), now), />one</, 'one report: its title, as before');
  assert.deepEqual(keys.keyAction('report', v([]), now), { files: [r('two').file], file: r('two').file }, 'no output set: the report it named last');
});

test('the Bug report key shows the session report, and a press opens that file', () => {
  const report = { file: path.join('qa', 'WEB-8685', 'BUG-due-date.md'), title: 'due date changing the start date repeats the due date request', ticket: 'WEB-8685', at: now - 300_000 };
  const svg = face('report', state({ evidence: evidence({ report }) }));
  assert.match(svg, />WEB-8685</);
  assert.match(svg, />due date</);
  assert.match(svg, />start date…</, 'a long title is cut after a whole word');
  const cut = face('report', state({ evidence: evidence({ report: { ...report, title: 'list view include orders starting within defaults to 30' } }) }));
  assert.match(cut, />starting…</, 'not "starting withi…"');
  assert.match(svg, />edited 5m ago</);
  assert.deepEqual(keys.keyAction('report', keys.deckView(state({ evidence: evidence({ report }) }), now), now), { files: [report.file], file: report.file });
  const none = face('report', state({ evidence: evidence({ name: 'Stream Deck Custom Actions', report: null }) }));
  assert.match(none, />no bug</);
  assert.match(none, />Stream Deck</);
  for (const s of [null, state(), state({ evidence: evidence({ report: null }) })]) assert.ok(keys.keyAction('report', keys.deckView(s, now), now).refuse);
});

test('Copy for Jira says ready or what to fix, and refuses a report that breaks a rule', () => {
  const report = { file: path.join('qa', 'WEB-8685', 'BUG-due-date.md'), title: 'due date', ticket: 'WEB-8685', at: now };
  const withCheck = (jira, flash = null) => ({ ...keys.deckView(state({ evidence: evidence({ report }) }), now), jira, jiraFlash: flash });
  const ready = withCheck({ ok: true, title: 'Due date is asked for twice', text: 'Steps to reproduce\n\n1. Log in to the app' });
  assert.match(keys.face('jira', ready, now), />COPY</);
  assert.match(keys.face('jira', ready, now), />WEB-8685</);
  assert.match(keys.face('jira', ready, now), />ready</);
  assert.deepEqual(keys.keyAction('jira', ready, now), { text: 'Steps to reproduce\n\n1. Log in to the app', title: 'Due date is asked for twice' });

  const broken = withCheck({ ok: false, short: 'em dash: step 3', message: 'step 3: contains an em dash' });
  assert.match(keys.face('jira', broken, now), />fix em dash:</);
  assert.match(keys.keyAction('jira', broken, now).refuse, /em dash/);

  assert.match(keys.face('jira', withCheck(ready.jira, { ok: true, text: 'copied', until: now + 1000 }), now), />copied</);
  assert.match(keys.face('jira', withCheck(ready.jira, { ok: true, text: 'copied', until: now - 1 }), now), />ready</, 'the flash ends');
  assert.ok(keys.keyAction('jira', { ...keys.deckView(state({ evidence: evidence({ report: null }) }), now), jira: null }, now).refuse);
  assert.match(keys.face('jira', { ...keys.deckView(state({ evidence: evidence({ report: null, name: 'Stream Deck Custom Actions' }) }), now), jira: null }, now), />no bug</);
});

test('test case mode: the case folder, every case file, and the Create-Jira-Tests cmd', () => {
  const cases = { folder: path.join('qa', 'PROJ-480'), count: 15, at: now - 120_000, cmd: path.join('qa', 'PROJ-480', 'Create-Jira-Tests-PROJ-480.cmd'), xray: path.join('qa', 'PROJ-480', 'XRAY-IMPORT.md'), ticket: 'PROJ-480' };
  const v = (over = {}) => ({ ...keys.deckView(state({ evidence: evidence({ mode: 'cases', cases: { ...cases, ...over } }) }), now), jira: null, editor: 'Sublime' });
  // 0,1: the case folder instead of the evidence.
  assert.match(keys.face('evidence', v(), now), />15 test cases</);
  assert.doesNotMatch(keys.face('evidence', v(), now), /shots/);
  assert.deepEqual(keys.keyAction('evidence', v(), now), { cases: cases.folder });
  // 1,1: every case file at once, in Sublime.
  assert.match(keys.face('report', v(), now), />PROJ-480</);
  assert.match(keys.face('report', v(), now), />open all 15</);
  assert.match(keys.face('report', v(), now), />in Sublime</);
  assert.deepEqual(keys.keyAction('report', v(), now), { caseFiles: cases.folder });
  assert.ok(keys.keyAction('report', v({ count: 0, xray: null }), now).refuse, 'nothing to open');
  // 2,1: the cmd, as before.
  assert.match(keys.face('jira', v(), now), />TESTS</);
  assert.match(keys.face('jira', v(), now), />cmd ready</);
  assert.deepEqual(keys.keyAction('jira', v(), now), { cmd: cases.cmd });
  assert.match(keys.face('jira', v({ cmd: null }), now), />no tests cmd</);
  assert.ok(keys.keyAction('jira', v({ cmd: null }), now).refuse);
  const reportMode = { ...keys.deckView(state({ evidence: evidence({ mode: 'report', cases, report: null }) }), now), jira: null };
  assert.match(keys.face('jira', reportMode, now), />no bug</, 'report mode keeps the bug report behaviour');
});

test('the case files open in copying order: XRAY-IMPORT.md, then TC1, TC2 ... TC10 by number', (t) => {
  const dir = tempDir(t);
  for (const f of ['TC10_j.csv', 'TC2_b.csv', 'TC1_a.csv', 'XRAY-IMPORT.md', 'xray-steps-import-PROJ-480.csv', 'BUG-x.md', 'Create-Jira-Tests-PROJ-480.cmd', 'TC3-notes.txt']) {
    fs.writeFileSync(path.join(dir, f), '');
  }
  fs.mkdirSync(path.join(dir, 'TC4_folder.csv'));
  assert.deepEqual(
    caseFilesIn(dir).map((f) => path.basename(f)),
    ['XRAY-IMPORT.md', 'TC1_a.csv', 'TC2_b.csv', 'TC10_j.csv'],
  );
  assert.deepEqual(caseFilesIn(path.join(dir, 'gone')), []);
});

// A case folder whose cmd points at a jira-bulk folder, as the tcs skill writes them.
function bulkSetup(t) {
  const root = tempDir(t);
  const bulk = path.join(root, 'jira bulk');
  const folder = path.join(root, 'PROJ-480-checkout');
  fs.mkdirSync(bulk);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(bulk, 'jira_create_story_tests.ps1'), "$script:BaseUrl = 'https://example.atlassian.net'\r\n");
  const cmd = path.join(folder, 'Create-Jira-Tests-PROJ-480.cmd');
  fs.writeFileSync(cmd, `@echo off\r\nset "JIRABULK=${bulk}"\r\nset "SCRIPT=%JIRABULK%\\jira_create_story_tests.ps1"\r\n`);
  for (const f of ['TC1_a.csv', 'TC2_b.csv', 'TC3_c.csv', 'TC10_j.csv']) fs.writeFileSync(path.join(folder, f), '');
  const csv = (rows) => '﻿' + rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\r\n') + '\r\n';
  return { bulk, folder, cmd, csv };
}

test('the Jira Tests the cmd created, in TC order, from its journals', (t) => {
  const { bulk, folder, cmd, csv } = bulkSetup(t);
  // The dry-run report: TC3 was already linked to the story. TC10's two
  // candidates made it Blocked, which proves nothing.
  fs.writeFileSync(
    path.join(bulk, 'jira-create-tests-PROJ-480-report.csv'),
    csv([['Tc', 'Summary', 'Result', 'ExistingKey'], ['TC3', 'Verify "quoted", with a comma', 'AlreadyLinked', 'PROJ-550'], ['TC1', 'x', 'Ready', ''], ['TC2', 'x', 'Blocked', 'PROJ-100']]),
  );
  // The first run created TC1 and TC10; the second created TC2 and made TC1
  // again. TC3 was created in a run that died before reading it back: no proof.
  fs.writeFileSync(
    path.join(bulk, 'jira-create-tests-PROJ-480-execution-20261001-113709-767.csv'),
    csv([['Utc', 'Tc', 'Summary', 'Key', 'Id', 'Result', 'Detail'], ['u', 'TC1', 's', '', '', 'CreateAttempting', ''], ['u', 'TC1', 's', 'PROJ-556', '1', 'Created', ''], ['u', 'TC1', 's', 'PROJ-556', '1', 'VerifiedCreatedAndLinked', ''], ['u', 'TC10', 's', 'PROJ-565', '2', 'VerifiedCreatedAndLinked', ''], ['u', 'TC3', 's', 'PROJ-599', '9', 'Created', '']]),
  );
  fs.writeFileSync(
    path.join(bulk, 'jira-create-tests-PROJ-480-execution-20261002-090000-000.csv'),
    csv([['Utc', 'Tc', 'Summary', 'Key', 'Id', 'Result', 'Detail'], ['u', 'TC2', 's', 'PROJ-571', '3', 'VerifiedCreatedAndLinked', ''], ['u', 'TC1', 's', 'PROJ-572', '4', 'VerifiedCreatedAndLinked', ''], ['u', 'TC9', 's', 'PROJ-573', '5', 'VerifiedCreatedAndLinked', ''], ['u', 'TC2', 's', 'not a key', '6', 'VerifiedCreatedAndLinked', '']]),
  );
  // Another story's journal in the same folder is left alone.
  fs.writeFileSync(path.join(bulk, 'jira-create-tests-PROJ-48-execution-20261003-000000-000.csv'), csv([['Utc', 'Tc', 'Key', 'Result'], ['u', 'TC1', 'PROJ-999', 'Created']]));

  const r = createdTests(cmd, folder);
  assert.equal(r.site, 'https://example.atlassian.net');
  assert.deepEqual(
    r.tests.map((x) => [x.tc, x.key]),
    [
      ['TC1', 'PROJ-572'],
      ['TC2', 'PROJ-571'],
      ['TC3', 'PROJ-550'],
      ['TC10', 'PROJ-565'],
    ],
    'TC order; the newer run wins; TC9 has no file any more; a bad key, a Blocked row and an unread Created row prove nothing',
  );
  assert.equal(r.tests[0].url, 'https://example.atlassian.net/browse/PROJ-572');
  assert.deepEqual(readCsv(path.join(bulk, 'jira-create-tests-PROJ-480-report.csv'))[0].Summary, 'Verify "quoted", with a comma');
});

test('no Jira Tests to open: no journal, no tool, or a site that is not plain https', (t) => {
  const { bulk, folder, cmd, csv } = bulkSetup(t);
  assert.equal(createdTests(cmd, folder), null, 'the cmd has not been run');
  fs.writeFileSync(path.join(bulk, 'jira-create-tests-PROJ-480-execution-1.csv'), csv([['Tc', 'Key', 'Result'], ['TC1', 'PROJ-556', 'VerifiedCreatedAndLinked']]));
  assert.equal(createdTests(cmd, folder).tests.length, 1);
  fs.writeFileSync(path.join(bulk, 'jira_create_story_tests.ps1'), "$script:BaseUrl = 'http://example.atlassian.net'");
  assert.equal(createdTests(cmd, folder), null, 'not https');
  assert.equal(createdTests(path.join(folder, 'Create-Jira-Bugs-PROJ-480.cmd'), folder), null, 'not a Tests cmd');
  assert.equal(createdTests(null, folder), null);
});

test('the last key runs the cmd until every case is proved in Jira, then opens their Tests', () => {
  const cases = { folder: 'qa', count: 15, at: now, cmd: path.join('qa', 'Create-Jira-Tests-PROJ-480.cmd'), xray: null, ticket: 'PROJ-480' };
  const tests = (n) => Array.from({ length: n }, (_, i) => ({ tc: `TC${i + 1}`, key: `PROJ-${556 + i}`, url: `https://example.atlassian.net/browse/PROJ-${556 + i}` }));
  const v = (n, over = {}) => ({ ...keys.deckView(state({ evidence: evidence({ mode: 'cases', cases: { ...cases, ...over } }) }), now), jira: null, editor: 'Sublime', casesTests: tests(n) });

  assert.match(keys.face('jira', v(0), now), />cmd ready</);
  assert.deepEqual(keys.keyAction('jira', v(0), now), { cmd: cases.cmd });
  assert.match(keys.face('jira', v(12), now), />12 of 15 in Jira</);
  assert.deepEqual(keys.keyAction('jira', v(12), now), { cmd: cases.cmd }, 'some missing: the cmd creates those');

  assert.match(keys.face('jira', v(15), now), />JIRA</);
  assert.match(keys.face('jira', v(15), now), />open 15 Tests</);
  const all = keys.keyAction('jira', v(15), now);
  assert.equal(all.urls.length, 15);
  assert.equal(all.urls[0], 'https://example.atlassian.net/browse/PROJ-556', 'TC1 first');
  assert.equal(all.cmd, cases.cmd, 'held, it still shows the cmd');

  assert.match(keys.face('jira', v(15, { cmd: null }), now), />no tests cmd/);
  assert.doesNotMatch(keys.face('report', v(15), now), /Jira/, 'the files key opens files only');
});

// Reads a stored (uncompressed) zip, checking each entry's CRC.
function unzip(buf) {
  const files = {};
  let i = 0;
  while (buf.readUInt32LE(i) === 0x04034b50) {
    assert.equal(buf.readUInt16LE(i + 8), 0, 'stored');
    const size = buf.readUInt32LE(i + 18);
    const nameLength = buf.readUInt16LE(i + 26);
    const start = i + 30 + nameLength + buf.readUInt16LE(i + 28);
    const data = buf.subarray(start, start + size);
    assert.equal(zlib.crc32(data), buf.readUInt32LE(i + 14));
    files[buf.toString('utf8', i + 30, i + 30 + nameLength)] = data.toString('utf8');
    i = start + size;
  }
  assert.equal(buf.readUInt32LE(i), 0x02014b50, 'the central directory follows');
  return files;
}
