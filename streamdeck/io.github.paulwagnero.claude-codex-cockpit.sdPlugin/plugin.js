'use strict';
// Claude Codex Cockpit on a Stream Deck: usage bars on keys, Allow, Always or
// Deny for the request that waits, and what each open session is doing.
//
// Stream Deck runs this file with its own Node (Nodejs 24 in manifest.json)
// and these arguments:
//   -port <n> -pluginUUID <id> -registerEvent <name> -info <json>
// It talks to Stream Deck over a WebSocket on that port, and to the cockpit the
// way the permission hook does: server.json for the port and token, then
// /api/events for the state and POST /api/approvals/:id for an answer. No npm
// packages: Node 24 has WebSocket built in.
//
// The deck doesn't need the app open: with no cockpit server running, the
// plugin starts one (see startServer). It only watches while its keys are in
// view; the server holds requests only while someone watches.
//
// The first time a Stream Deck Mini shows up, it switches to the profile that
// ships with this plugin (profiles/Cockpit Mini), once.

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const keys = require('./keys');
const { jiraText, ReportError } = require('./jira-text');

const ROOT = path.join(fs.realpathSync(__dirname), '..', '..');
const config = require(path.join(ROOT, 'lib', 'config'));

const PLUGIN = 'io.github.paulwagnero.claude-codex-cockpit';
const PROFILE = 'profiles/Cockpit Mini';
const MINI = 1; // Stream Deck's device type for the Mini
const RETRY_MS = 3000;
const STARTING_RETRY_MS = 500;
const TICK_MS = 250; // the waiting request's border pulses every 500 ms
const LOG_MAX = 256 * 1024;
const NO_KEYS_MS = 5000;
const RESTART_AT_MOST_MS = 5 * 60 * 1000;
const HOLD_MS = 500; // held this long, the Evidence, Bug report and Copy for Jira keys do their second thing
const ON_RELEASE = new Set(['evidence', 'report', 'jira']); // keys that act on release, by how long they were held
const FLASH_MS = 6000; // how long Copy for Jira says "copied" or why not

const files = config.paths();
const LOG = path.join(files.home, 'streamdeck.log');
const STATE_FILE = path.join(files.home, 'streamdeck.json');

const args = parseArgs(process.argv.slice(2));
const instances = new Map(); // context -> action name
const places = new Map(); // context -> { device, column, row }: where the key is
const shown = new Map(); // context -> the SVG on it now
const firstSeen = new Map(); // approval id -> when the keys first showed it
const pressedAt = new Map(); // context -> when an ON_RELEASE key went down
let checked = { key: null, value: null }; // the bug report's Jira check, see checkReport
let jiraFlash = null; // { ok, text, until }: what Copy for Jira says after a press
let deck = null;
let cockpit = null; // { port, token } while the event stream is open
let stream = null; // that stream's request, to close it when no key is in view
let state = null;
let retry = null;
let refused = 0; // connections refused by a server that server.json says is alive
let server = null; // the cockpit server this plugin started, while it runs
let nextStart = 0;
let failedStarts = 0;
let noKeys = null;
let slots = []; // the session each session key shows, keys in deck order (keys.assignSlots)

// ---- Stream Deck ----

function connectDeck() {
  deck = new WebSocket(`ws://127.0.0.1:${args.port}`);
  deck.addEventListener('open', () => {
    send({ event: args.registerEvent, uuid: args.pluginUUID });
    log(`registered with Stream Deck ${args.info?.application?.version ?? '?'}`);
    for (const d of args.info?.devices ?? []) switchOnce(d.id, d);
    expectKeys();
  });
  deck.addEventListener('message', (e) => {
    try {
      onDeckEvent(JSON.parse(e.data));
    } catch (err) {
      log(`event failed: ${err.stack || err}`);
    }
  });
  // Stream Deck starts the plugin again when it needs it.
  deck.addEventListener('close', () => process.exit(0));
  deck.addEventListener('error', () => {});
}

function onDeckEvent(msg) {
  switch (msg.event) {
    case 'willAppear': {
      const action = actionName(msg.action);
      if (!action) return;
      instances.set(msg.context, action);
      shown.delete(msg.context);
      const at = msg.payload?.coordinates;
      places.set(msg.context, { device: String(msg.device ?? ''), column: at?.column ?? 99, row: at?.row ?? 99 });
      log(`key ${action}${at ? ` at ${at.column},${at.row}` : ''}`);
      render();
      if (!stream) connectCockpit();
      else rewatch();
      return;
    }
    case 'willDisappear':
      instances.delete(msg.context);
      places.delete(msg.context);
      shown.delete(msg.context);
      pressedAt.delete(msg.context);
      // Another page, another profile, or the device unplugged: stop watching,
      // so the server stops holding requests for keys nobody sees.
      if (!instances.size) disconnect();
      else rewatch();
      return;
    case 'keyDown':
      if (!instances.has(msg.context)) return;
      // These act on release: how long the key was held decides what opens.
      if (ON_RELEASE.has(instances.get(msg.context))) pressedAt.set(msg.context, Date.now());
      else onKey(msg.context, instances.get(msg.context));
      return;
    case 'keyUp': {
      const action = instances.get(msg.context);
      if (!ON_RELEASE.has(action) || !pressedAt.has(msg.context)) return;
      const held = Date.now() - pressedAt.get(msg.context) >= HOLD_MS;
      pressedAt.delete(msg.context);
      if (action === 'evidence') openEvidence(msg.context, held);
      else if (action === 'report') openReport(msg.context, held);
      else copyForJira(msg.context, held);
      return;
    }
    case 'deviceDidConnect':
      log(`device ${msg.deviceInfo?.name ?? msg.device} connected (type ${msg.deviceInfo?.type})`);
      switchOnce(msg.device, msg.deviceInfo);
      expectKeys();
      return;
    case 'deviceDidDisconnect':
      log(`device ${msg.device} disconnected`);
      return;
    case 'systemDidWakeUp':
      shown.clear();
      render();
      return;
  }
}

function send(msg) {
  if (deck?.readyState === WebSocket.OPEN) deck.send(JSON.stringify(msg));
}

function actionName(uuid) {
  const name = typeof uuid === 'string' && uuid.startsWith(`${PLUGIN}.`) ? uuid.slice(PLUGIN.length + 1) : '';
  return keys.ACTIONS.includes(name) ? name : null;
}

// The Mini gets the cockpit layout the first time it shows up; Stream Deck
// asks before it installs the profile. After that the profile is yours.
function switchOnce(device, info) {
  if (info?.type !== MINI) return;
  const saved = readState();
  const done = Array.isArray(saved.switched) ? saved.switched : [];
  if (done.includes(device)) return;
  send({ event: 'switchToProfile', context: args.pluginUUID, device, payload: { profile: PROFILE } });
  writeState({ ...saved, switched: [...done, device] });
  log(`switched ${info.name || device} to ${PROFILE}`);
}

// Stream Deck doesn't always say which keys are showing: when it starts and
// the device attaches in the same moment, willAppear never comes, though a
// restarted plugin gets it at once (seen with 7.6.0). So if no key shows up
// soon after registering or a device connecting, restart once; Stream Deck
// starts the plugin again within seconds. At most every few minutes, so a
// device showing some other profile can't keep it restarting.
function expectKeys() {
  clearTimeout(noKeys);
  noKeys = setTimeout(() => {
    if (instances.size) return;
    const saved = readState();
    if (Date.now() - (saved.restartedAt ?? 0) < RESTART_AT_MOST_MS) return;
    writeState({ ...saved, restartedAt: Date.now() });
    log('no keys reported by Stream Deck: restarting to get them');
    process.exit(0);
  }, NO_KEYS_MS);
}

// ---- the keys ----

function view(now) {
  const ids = new Set((state?.approvals ?? []).map((a) => a.id));
  for (const id of firstSeen.keys()) if (!ids.has(id)) firstSeen.delete(id);
  const first = state?.approvals?.[0];
  if (first && !firstSeen.has(first.id)) firstSeen.set(first.id, now);
  const v = keys.deckView(state, now, (id) => (firstSeen.get(id) ?? now) + keys.ARM_MS, Boolean(server) && !state);
  const cases = keys.casesMode(v);
  return {
    ...v,
    jira: checkReport(v.evidence?.report),
    jiraFlash,
    // Where the case files and bug reports open (openFilesInEditor).
    editor: editorName(),
    // The cases jira-bulk has proved are in Jira, in TC order (createdTests).
    casesTests: cases ? (createdTestsCached(v.evidence.cases)?.tests ?? []) : [],
  };
}

// The bug report checked against the Jira rules, read again only when the
// file changes: { ok, title, text }, { ok: false, short, message }, or null
// when it can't be read.
function checkReport(report) {
  if (!report?.file) return null;
  const key = `${report.file}|${report.at}`;
  if (checked.key === key) return checked.value;
  let value = null;
  try {
    value = { ok: true, ...jiraText(fs.readFileSync(report.file, 'utf8')) };
  } catch (err) {
    if (err instanceof ReportError) value = { ok: false, short: err.short, message: err.message };
  }
  checked = { key, value };
  return value;
}

function render() {
  const now = Date.now();
  const v = view(now);
  // Session keys take the sessions in deck order: left to right, top to bottom.
  const sessionKeys = [...instances].filter(([, a]) => a === 'session').map(([c]) => c).sort(byPlace);
  if (v.connected) slots = keys.assignSlots(v.windows, slots, sessionKeys.length);
  const placeOf = new Map(sessionKeys.map((c, i) => [c, slots[i] ?? null]));
  for (const [context, action] of instances) {
    const image = keys.face(action, v, now, placeOf.get(context) ?? null);
    if (shown.get(context) === image) continue;
    shown.set(context, image);
    send({ event: 'setImage', context, payload: { image: keys.dataUrl(image), target: 0 } });
  }
}

function byPlace(a, b) {
  const p = places.get(a);
  const q = places.get(b);
  return p.device.localeCompare(q.device) || p.row - q.row || p.column - q.column;
}

async function onKey(context, action) {
  const what = keys.keyAction(action, view(Date.now()), Date.now());
  if (what.ignore) return;
  if (what.refuse) {
    log(`${action}: ${what.refuse}`);
    return send({ event: 'showAlert', context });
  }
  const ok = await answer(what.id, what.decision);
  log(`${action}: ${what.decision} ${ok ? 'sent' : 'failed'}`);
  send({ event: ok ? 'showOk' : 'showAlert', context });
}

// A press shows the evidence folder in Explorer (Finder) with its newest
// image selected; held, it opens that image in its own app.
function openEvidence(context, held) {
  const what = keys.keyAction('evidence', view(Date.now()), Date.now());
  if (what.refuse) {
    log(`evidence: ${what.refuse}`);
    return send({ event: 'showAlert', context });
  }
  if (what.cases) {
    // Test case mode: the case folder, pressed or held.
    const ok = reveal(what.cases, null);
    log(`evidence: showed the test case folder${ok ? '' : ' (failed)'}`);
    return send({ event: ok ? 'showOk' : 'showAlert', context });
  }
  const ok = held && what.newest ? openFile(what.newest) : reveal(what.open, what.newest);
  log(`evidence: ${held && what.newest ? 'opened the newest image' : 'showed the folder'}${ok ? '' : ' (failed)'}`);
  send({ event: ok ? 'showOk' : 'showAlert', context });
}

// A press opens the bug report in VS Code; held, it shows the file in
// Explorer (Finder).
function openReport(context, held) {
  const what = keys.keyAction('report', view(Date.now()), Date.now());
  if (what.refuse) {
    log(`report: ${what.refuse}`);
    return send({ event: 'showAlert', context });
  }
  if (what.caseFiles) {
    // Test case mode, pressed or held: every case file at once, to copy from.
    const files = caseFilesIn(what.caseFiles);
    const ok = openFilesInEditor(files);
    log(`report: opened ${files.length} test case file(s) in ${editorName()}${ok ? '' : ' (failed)'}`);
    return send({ event: ok ? 'showOk' : 'showAlert', context });
  }
  // Every bug report of the latest output, in one new editor window; held, the first in Explorer.
  const ok = held ? reveal(path.dirname(what.file), what.file) : openFilesInEditor(what.files);
  log(`report: ${held ? 'showed the file' : `opened ${what.files.length} bug report(s) in ${editorName()}`}${ok ? '' : ' (failed)'}`);
  send({ event: ok ? 'showOk' : 'showAlert', context });
}

// A press copies the report's steps, actual and expected result as its Jira
// ticket reads; held, its title, for the Summary field. A report that breaks
// a rule copies nothing: the key says what to fix.
function copyForJira(context, held) {
  const now = Date.now();
  const v = view(now);
  const what = keys.keyAction('jira', v, now);
  const say = (ok, text) => {
    jiraFlash = { ok, text, until: Date.now() + FLASH_MS };
    render();
    send({ event: ok ? 'showOk' : 'showAlert', context });
  };
  if (what.refuse) {
    log(`jira: ${what.refuse}`);
    if (keys.casesMode(v)) return say(false, 'no tests cmd yet');
    return say(false, v.jira && !v.jira.ok ? `not copied: ${v.jira.short}` : 'not copied');
  }
  if (what.urls) {
    // Test case mode, every case proved in Jira: their Tests as tabs of a new
    // Chrome window, TC1's first. Held: show the cmd file.
    const ok = held ? reveal(path.dirname(what.cmd), what.cmd) : openInBrowser(what.urls);
    log(`jira: ${held ? `showed ${path.basename(what.cmd)}` : `opened ${what.urls.length} Jira Test(s)`}${ok ? '' : ' (failed)'}`);
    return say(ok, ok ? (held ? 'cmd shown' : 'tabs opened') : 'could not open');
  }
  if (what.cmd) {
    // Test case mode, cases still to create: run Create-Jira-Tests-<STORY>.cmd
    // in its own window, as a double-click would. It checks Jira read-only first,
    // shows the preview and creates nothing until you type CREATE and the count.
    // Held: show the file.
    const ok = held ? reveal(path.dirname(what.cmd), what.cmd) : runCmd(what.cmd);
    log(`jira: ${held ? 'showed' : 'started'} ${path.basename(what.cmd)}${ok ? '' : ' (failed)'}`);
    return say(ok, ok ? (held ? 'cmd shown' : 'cmd started') : 'could not start');
  }
  copyText(held ? what.title : what.text, (ok) => {
    log(`jira: ${held ? 'the title' : 'steps, actual and expected'} ${ok ? 'copied' : 'not copied, the clipboard failed'}`);
    say(ok, ok ? (held ? 'title copied' : 'copied') : 'clipboard failed');
  });
}

// Windows: clip.exe reads UTF-16 without a byte order mark as Unicode (with
// one, the mark lands in the clipboard as a character of its own). macOS: pbcopy.
function copyText(text, done) {
  let finished = false;
  const finish = (ok) => finished || ((finished = true), done(ok));
  let child;
  try {
    if (process.platform === 'win32') child = spawn('clip.exe', [], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    else if (process.platform === 'darwin') child = spawn('pbcopy', [], { stdio: ['pipe', 'ignore', 'ignore'] });
    else return finish(false);
  } catch {
    return finish(false);
  }
  child.on('error', () => finish(false));
  child.on('exit', (code) => finish(code === 0));
  child.stdin.on('error', () => finish(false));
  child.stdin.end(process.platform === 'win32' ? Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'utf16le') : Buffer.from(text, 'utf8'));
}

// A case folder's files in the order you copy them: XRAY-IMPORT.md first (the
// titles and descriptions, which the CSVs don't hold), then TC1, TC2 ... TC15
// by number, not TC1, TC10, TC11 as a name sort would put them.
function caseFilesIn(folder) {
  let names = [];
  try {
    names = fs.readdirSync(folder, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
  } catch {
    return [];
  }
  const number = (n) => Number(/^TC(\d+)/i.exec(n)[1]);
  const cases = names.filter((n) => /^TC\d+[_-].*\.csv$/i.test(n)).sort((a, b) => number(a) - number(b) || a.localeCompare(b));
  const xray = names.filter((n) => /^XRAY-IMPORT\.md$/i.test(n));
  return [...xray, ...cases].map((n) => path.join(folder, n));
}

// Sublime Text's command line helper, looked for once: on the PATH, then
// where its installers put it. Null when it isn't installed.
let sublime;
function sublimePath() {
  if (sublime !== undefined) return sublime;
  const env = process.env;
  const onPath = (name) => String(env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, name));
  const candidates =
    process.platform === 'win32'
      ? [
          ...onPath('subl.exe'),
          path.join(env.ProgramFiles || 'C:\\Program Files', 'Sublime Text', 'subl.exe'),
          path.join(env.ProgramFiles || 'C:\\Program Files', 'Sublime Text 3', 'subl.exe'),
          env['ProgramFiles(x86)'] && path.join(env['ProgramFiles(x86)'], 'Sublime Text 3', 'subl.exe'),
          env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'Sublime Text', 'subl.exe'),
          env.USERPROFILE && path.join(env.USERPROFILE, 'scoop', 'apps', 'sublime-text', 'current', 'subl.exe'),
        ]
      : process.platform === 'darwin'
        ? ['/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl', ...onPath('subl')]
        : onPath('subl');
  sublime = candidates.filter(Boolean).find((p) => usablePath(p, 'file')) ?? null;
  log(sublime ? `Sublime Text at ${sublime}` : 'Sublime Text not found: test case files open in VS Code');
  return sublime;
}

function editorName() {
  return sublimePath() ? 'Sublime' : 'VS Code';
}

// Several files in one new editor window, in order: Sublime Text when it is
// installed (subl -n), else VS Code (code -n).
function openFilesInEditor(files) {
  const usable = files.filter((f) => usablePath(f, 'file'));
  if (!usable.length) return false;
  const subl = sublimePath();
  if (subl) return launch(subl, ['-n', ...usable], false, undefined, true);
  if (process.platform !== 'win32') return launch('code', ['-n', ...usable]);
  if (usable.some((f) => f.includes('%'))) return false; // cmd would expand it
  return launch('cmd.exe', ['/d', '/s', '/c', `"code -n ${usable.map((f) => `"${f}"`).join(' ')}"`], true, undefined, true);
}

// ---- the Jira Tests a case folder's cmd created ----

const JIRA_KEY = /^[A-Z][A-Z0-9]+-[0-9]+$/;
const JIRA_SITE = /^https:\/\/[A-Za-z0-9.-]+$/;

// The Tests jira-bulk has proved are in Jira for a case folder, in TC order,
// read where its Create-Jira-Tests-<STORY>.cmd says the tool lives (set
// "JIRABULK=..."). Proof is the tool's own: a Test it found already linked to
// the story in its last dry run (AlreadyLinked, ExistingKey), or one it created
// and read back (VerifiedCreatedAndLinked in an execution journal, oldest run
// first, so a newer key replaces an older one). A plain Created row, never read
// back, is not proof. Only cases that still have a TC file count. The Jira site
// is the tool's own $script:BaseUrl.
// { site, tests: [{ tc, key, url }] }, or null when there is nothing to open.
function createdTests(cmdFile, folder) {
  const story = /^Create-Jira-Tests-(.+)\.cmd$/i.exec(path.basename(String(cmdFile || '')))?.[1];
  if (!story) return null;
  let bulk;
  let site;
  try {
    bulk = /^set "JIRABULK=([^"]+)"/im.exec(fs.readFileSync(cmdFile, 'utf8'))?.[1];
    if (!bulk) return null;
    site = /\$script:BaseUrl\s*=\s*'([^']+)'/.exec(fs.readFileSync(path.join(bulk, 'jira_create_story_tests.ps1'), 'utf8'))?.[1];
  } catch {
    return null;
  }
  if (!site || !JIRA_SITE.test(site)) return null;
  const keys = new Map(); // TC number -> key
  const take = (rows, column, ok) => {
    for (const row of rows) {
      const tc = /^TC(\d+)$/i.exec(row.Tc || '')?.[1];
      if (tc && JIRA_KEY.test(row[column] || '') && ok(row)) keys.set(Number(tc), row[column]);
    }
  };
  take(readCsv(path.join(bulk, `jira-create-tests-${story}-report.csv`)), 'ExistingKey', (row) => row.Result === 'AlreadyLinked');
  let journals = [];
  try {
    journals = fs.readdirSync(bulk).filter((n) => n.startsWith(`jira-create-tests-${story}-execution-`) && n.endsWith('.csv')).sort();
  } catch {}
  for (const j of journals) take(readCsv(path.join(bulk, j)), 'Key', (row) => row.Result === 'VerifiedCreatedAndLinked');
  const present = new Set(caseFilesIn(folder).map((f) => /^TC(\d+)/i.exec(path.basename(f))?.[1]).filter(Boolean).map(Number));
  const tests = [...keys]
    .filter(([tc]) => present.has(tc))
    .sort(([a], [b]) => a - b)
    .map(([tc, key]) => ({ tc: `TC${tc}`, key, url: `${site}/browse/${key}` }));
  return tests.length ? { site, tests } : null;
}

// A CSV as PowerShell's Export-Csv writes it: quoted fields, "" for a quote,
// a byte order mark before the header. Rows as objects; [] when unreadable.
function readCsv(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch {
    return [];
  }
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') (field += '"'), i++;
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') row.push(field), (field = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field), rows.push(row), (row = []), (field = '');
    } else field += c;
  }
  if (field || row.length) row.push(field), rows.push(row);
  const [head, ...body] = rows.filter((r) => r.length > 1 || r[0]);
  return head ? body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? '']))) : [];
}

// createdTests for the keys, read again at most every few seconds.
let testsSeen = { key: null, at: 0, value: null };
function createdTestsCached(cases) {
  const key = `${cases?.cmd}|${cases?.folder}`;
  if (testsSeen.key !== key || Date.now() - testsSeen.at > 5000) {
    testsSeen = { key, at: Date.now(), value: cases?.cmd ? createdTests(cases.cmd, cases.folder) : null };
  }
  return testsSeen.value;
}

// Chrome, looked for once where its installers put it. Null when it isn't there.
let chrome;
function chromePath() {
  if (chrome !== undefined) return chrome;
  const env = process.env;
  const candidates =
    process.platform === 'win32'
      ? [
          env.ProgramFiles && path.join(env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
          env['ProgramFiles(x86)'] && path.join(env['ProgramFiles(x86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
          env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        ]
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
        : [];
  chrome = candidates.filter(Boolean).find((p) => usablePath(p, 'file')) ?? null;
  log(chrome ? `Chrome at ${chrome}` : 'Chrome not found: Jira tabs open in the default browser');
  return chrome;
}

// Jira pages as tabs of one new Chrome window, in order; without Chrome, each
// in the default browser. Only https addresses on a plain host get through.
function openInBrowser(urls) {
  const ok = urls.filter((u) => /^https:\/\/[A-Za-z0-9.-]+\/browse\/[A-Z][A-Z0-9]+-[0-9]+$/.test(u));
  if (!ok.length) return false;
  const c = chromePath();
  if (c && process.platform === 'win32') return launch(c, ['--new-window', ...ok]);
  if (process.platform === 'darwin') return launch('open', ['-a', 'Google Chrome', ...ok]);
  if (process.platform === 'win32') return ok.every((u) => launch('cmd.exe', ['/d', '/s', '/c', `"start "" "${u}""`], true, undefined, true));
  return ok.every((u) => launch('xdg-open', [u]));
}

// A .cmd in a console window of its own, started in its folder: `start` gives
// it the window, and cmd's /s reads the quoted line as one.
function runCmd(file) {
  // cmd expands %NAME% even inside quotes, so a path holding % is not run.
  if (process.platform !== 'win32' || !/\.cmd$/i.test(file) || /%/.test(file) || !usablePath(file, 'file')) return false;
  // Hidden: only the outer cmd, which just runs `start`. The window `start` opens is the cmd's own.
  return launch('cmd.exe', ['/d', '/s', '/c', `"start "" "${file}""`], true, path.dirname(file), true);
}

// The paths come from the cockpit's own state, but they go to another program
// on the command line: only one that exists, and no quote to break out with.
function usablePath(p, kind) {
  if (typeof p !== 'string' || !p || /["\r\n]/.test(p)) return false;
  try {
    const st = fs.statSync(p);
    return kind === 'dir' ? st.isDirectory() : st.isFile();
  } catch {
    return false;
  }
}

function reveal(folder, file) {
  if (!usablePath(folder, 'dir')) return false;
  const pick = usablePath(file, 'file') && path.dirname(file) === folder ? file : null;
  // explorer.exe reads its own command line: /select,"C:\x\y.png" as one piece.
  if (process.platform === 'win32') return launch('explorer.exe', [pick ? `/select,"${pick}"` : `"${folder}"`], true);
  if (process.platform === 'darwin') return launch('open', pick ? ['-R', pick] : [folder]);
  return launch('xdg-open', [folder]);
}

function openFile(file) {
  if (!usablePath(file, 'file')) return false;
  if (process.platform === 'win32') return launch('explorer.exe', [`"${file}"`], true);
  return launch(process.platform === 'darwin' ? 'open' : 'xdg-open', [file]);
}

// hide: for a console helper (cmd, subl) whose own window would only flash;
// never for Explorer, whose window is the point.
function launch(command, argv, verbatim = false, cwd = undefined, hide = false) {
  try {
    const child = spawn(command, argv, { detached: true, stdio: 'ignore', windowsVerbatimArguments: verbatim, cwd, windowsHide: hide });
    child.on('error', (err) => log(`could not start ${command}: ${err.message}`));
    child.unref();
    return true;
  } catch (err) {
    log(`could not start ${command}: ${err.message}`);
    return false;
  }
}

// ---- the cockpit ----

// Session keys show the digest, so the server runs it while they're in view.
function readsDigest() {
  for (const action of instances.values()) if (action === 'session') return true;
  return false;
}

// Session keys came or went: watch again, saying whether the digest is read.
// The new stream opens before the old one closes, so the keys don't blink.
function rewatch() {
  if (!stream || stream.digest === readsDigest()) return;
  const old = stream;
  old.replaced = true;
  stream = null;
  connectCockpit();
  old.destroy();
}

// Watches the cockpit while a key is in view; with none running, starts one.
function connectCockpit() {
  clearTimeout(retry);
  retry = null;
  if (stream || !instances.size) return;
  const info = readServerFile();
  if (!info || refused >= 3) {
    startServer();
    return later(server ? STARTING_RETRY_MS : RETRY_MS);
  }
  let done = false;
  const digest = readsDigest();
  const req = http.get({ host: '127.0.0.1', port: info.port, path: digest ? '/api/events?digest=1' : '/api/events', agent: false }, (res) => {
    if (res.statusCode !== 200) {
      res.resume();
      return end();
    }
    cockpit = info;
    refused = 0;
    log(`connected to the cockpit on port ${info.port}${server ? ' (started by the plugin)' : ''}${digest ? ', with the digest' : ''}`);
    res.setEncoding('utf8');
    const parse = sseParser((event, data) => {
      if (event !== 'state') return;
      state = JSON.parse(data);
      render();
    });
    res.on('data', parse);
    res.on('end', end);
    res.on('close', end);
    res.on('error', end);
  });
  req.on('error', () => {
    if (!cockpit && !req.replaced) refused++;
    end();
  });
  req.digest = digest;
  stream = req;

  // The cockpit went away, or we stopped watching: the next tick shows that.
  // Its pending requests went with it; their hooks fall back to the terminal.
  function end() {
    if (done) return;
    done = true;
    if (req.replaced) return; // rewatch() opened the next one
    if (cockpit) log('lost the cockpit');
    cockpit = null;
    state = null;
    stream = null;
    later(RETRY_MS);
  }
}

function later(ms) {
  if (!retry && instances.size) retry = setTimeout(connectCockpit, ms);
}

function disconnect() {
  clearTimeout(retry);
  retry = null;
  refused = 0;
  stream?.destroy();
}

// No cockpit running: start its server here, on Stream Deck's own Node, so
// the keys work without the app. It lives as long as this plugin does: with
// CLAUDE_CODEX_COCKPIT_PARENT_PID it shuts down within 2 s of the plugin going,
// so quitting Stream Deck stops it. The app reuses it when opened, and starts
// its own if this one goes away. Two starting at once is fine: the second
// finds the port taken and steps aside.
function startServer() {
  if (server || Date.now() < nextStart) return;
  let out = 'ignore';
  try {
    fs.mkdirSync(files.home, { recursive: true });
    out = fs.openSync(path.join(files.home, 'server.log'), 'a');
  } catch {}
  const started = Date.now();
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: { ...process.env, CLAUDE_CODEX_COCKPIT_PARENT_PID: String(process.pid) },
    stdio: ['ignore', out, out],
    windowsHide: true,
  });
  if (typeof out === 'number') fs.closeSync(out);
  server = child;
  refused = 0;
  log(`no cockpit running: started its server (pid ${child.pid})`);
  child.on('error', (err) => log(`could not start the cockpit server: ${err.message}`));
  child.on('exit', (code) => {
    if (server === child) server = null;
    // A quick exit 0 means another cockpit had the port: fine. A quick
    // failure (port taken by something else) backs off, up to a minute.
    failedStarts = code !== 0 && Date.now() - started < 10_000 ? failedStarts + 1 : 0;
    nextStart = failedStarts ? Date.now() + Math.min(60_000, RETRY_MS * 2 ** failedStarts) : 0;
    log(`the cockpit server stopped (exit ${code})`);
  });
}

function answer(id, decision) {
  return new Promise((resolve) => {
    if (!cockpit) return resolve(false);
    const body = JSON.stringify({ decision });
    const req = http.request(
      {
        host: '127.0.0.1',
        port: cockpit.port,
        path: `/api/approvals/${id}`,
        method: 'POST',
        agent: false,
        timeout: 3000,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'X-Cockpit-Token': cockpit.token },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
    req.end(body);
  });
}

// Same checks as the hook: the server writes this file on start and removes
// it on stop; a dead pid means a crash left it behind.
function readServerFile() {
  try {
    const info = JSON.parse(fs.readFileSync(files.serverFile, 'utf8'));
    return Number.isInteger(info.port) && typeof info.token === 'string' && isAlive(info.pid) ? info : null;
  } catch {
    return null;
  }
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// Server-Sent Events, as server/sse.js writes them: event and data lines,
// a blank line between events, comment lines as heartbeats.
function sseParser(onEvent) {
  let buffer = '';
  return (chunk) => {
    buffer += chunk;
    let cut;
    while ((cut = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      let event = 'message';
      const data = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (data.length) onEvent(event, data.join('\n'));
    }
  };
}

// ---- small things ----

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i + 1 < argv.length; i += 2) out[argv[i].replace(/^-+/, '')] = argv[i + 1];
  try {
    out.info = JSON.parse(out.info);
  } catch {
    out.info = null;
  }
  return out;
}

function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return s && typeof s === 'object' ? s : {};
  } catch {
    return {};
  }
}

function writeState(s) {
  try {
    fs.mkdirSync(files.home, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(s));
  } catch {}
}

function log(line) {
  try {
    fs.mkdirSync(files.home, { recursive: true });
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > LOG_MAX) fs.renameSync(LOG, `${LOG}.old`);
    fs.appendFileSync(LOG, `${new Date().toISOString()}  ${line}\n`);
  } catch {}
}

if (require.main === module) {
  process.on('uncaughtException', (err) => {
    log(`crashed: ${err.stack || err}`);
    process.exit(1);
  });
  log(`starting (node ${process.versions.node}, ${ROOT})`);
  connectDeck();
  setInterval(render, TICK_MS);
}

module.exports = { sseParser, parseArgs, actionName, caseFilesIn, createdTests, readCsv };
