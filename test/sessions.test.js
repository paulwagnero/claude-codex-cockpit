'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { SessionsSource, parseClaudeTranscript, parseCodexRollout, toolLine } = require('../server/sessions');
const { groupSessions } = require('../server');
const { tempDir } = require('./helpers');

const jsonl = (...entries) => entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
const ts = (s) => new Date(Date.UTC(2026, 8, 28, 12, 0, s)).toISOString();

// ---- Claude Code transcript ----

const claudeTranscript = jsonl(
  { type: 'ai-title', aiTitle: 'Old title' },
  { type: 'user', timestamp: ts(1), message: { role: 'user', content: '<local-command-caveat>Caveat: ...</local-command-caveat>' } },
  { type: 'user', timestamp: ts(2), message: { role: 'user', content: '<command-name>/effort</command-name>\n<command-message>effort</command-message>\n<command-args>max</command-args>' } },
  { type: 'user', timestamp: ts(3), isMeta: true, message: { role: 'user', content: 'meta, not yours' } },
  { type: 'user', timestamp: ts(4), message: { role: 'user', content: [{ type: 'text', text: 'run the tests please' }] } },
  { type: 'assistant', timestamp: ts(5), message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: '**Running** them `now`.' }] } },
  { type: 'assistant', timestamp: ts(6), message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test\n--verbose' } }] } },
  { type: 'user', timestamp: ts(7), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
  { type: 'assistant', timestamp: ts(8), isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'a subagent talking' }] } },
  { type: 'ai-title', aiTitle: 'Fix the flaky tests' },
);

test('Claude transcript: title, your words, its words and tool calls; noise and subagents left out', () => {
  const t = parseClaudeTranscript(claudeTranscript, '/work/shop');
  assert.equal(t.title, 'Fix the flaky tests');
  assert.equal(t.interrupted, false);
  assert.equal(t.lastAt, Date.parse(ts(8)));
  assert.deepEqual(
    t.recent.map(({ kind, text }) => [kind, text]),
    [
      ['you', '/effort max'],
      ['you', 'run the tests please'],
      ['agent', 'Running them now.'],
      ['tool', 'Bash npm test --verbose'],
    ],
  );
});

test('Claude transcript: a stopped turn reads as interrupted until the next message', () => {
  const stopped = jsonl({ type: 'user', timestamp: ts(9), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
  assert.equal(parseClaudeTranscript(claudeTranscript + stopped, '').interrupted, true);
  const again = jsonl({ type: 'user', timestamp: ts(10), message: { role: 'user', content: 'go on' } });
  assert.equal(parseClaudeTranscript(claudeTranscript + stopped + again, '').interrupted, false);
});

test('tool lines name the tool and its target', () => {
  assert.equal(toolLine('Edit', { file_path: path.resolve('/w/src/a.js'), old_string: 'x', new_string: 'y' }, path.resolve('/w')), `Edit ${path.join('src', 'a.js')}`);
  assert.equal(toolLine('Task', { description: 'Find usages' }, ''), 'Task Find usages');
  assert.equal(toolLine('WebFetch', { url: 'https://example.com' }, ''), 'WebFetch https://example.com');
});

// ---- Codex rollout ----

const codexHead = jsonl({ timestamp: ts(0), type: 'session_meta', payload: { session_id: 'cx-1', id: 'cx-1', cwd: 'D:\\Repos\\astro', originator: 'codex-tui' } });
const codexEvents = (...events) => jsonl(...events.map(([s, payload, type = 'event_msg']) => ({ timestamp: ts(s), type, payload })));

test('Codex rollout: session id, folder, messages and the turn lifecycle', () => {
  const tail = codexEvents(
    [1, { type: 'task_started', turn_id: 'a' }],
    [2, { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'where are we?' }] } }],
    [3, { type: 'item_completed', item: { type: 'CommandExecution', parsed_cmd: [{ cmd: 'git status' }], command: ['pwsh', '-Command', 'git status'], status: 'completed' } }],
    [4, { type: 'item_completed', item: { type: 'FileChange', changes: { 'D:\\Repos\\astro\\HANDOVER.md': { type: 'update' } } } }],
    [5, { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'Text', text: 'All clean, see :codex-file-citation{path="D:/Repos/astro/HANDOVER.md" line_start=1}' }] } }],
    [6, { type: 'task_complete', turn_id: 'a' }],
  );
  const r = parseCodexRollout(codexHead, tail);
  assert.equal(r.id, 'cx-1');
  assert.equal(r.cwd, 'D:\\Repos\\astro');
  assert.equal(r.status, 'your-turn');
  assert.deepEqual(r.recent.map(({ kind, text }) => [kind, text]), [
    ['you', 'where are we?'],
    ['tool', 'Run git status'],
    ['tool', 'Edit HANDOVER.md'],
    ['agent', 'All clean, see HANDOVER.md'],
  ]);
});

test('Codex rollout: started is working, aborted is interrupted', () => {
  assert.equal(parseCodexRollout(codexHead, codexEvents([1, { type: 'task_started' }])).status, 'working');
  const aborted = parseCodexRollout(codexHead, codexEvents([1, { type: 'task_started' }], [2, { type: 'turn_aborted', reason: 'interrupted' }]));
  assert.equal(aborted.status, 'interrupted');
  assert.deepEqual(aborted.recent.at(-1).text, 'interrupted');
});

// ---- the live source ----

const deadPid = () =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', '']);
    child.on('close', () => resolve(child.pid));
  });

test('Claude sessions come from the registry: live pid only, status from Claude Code itself', async (t) => {
  const claudeDir = tempDir(t);
  const cwd = path.join(claudeDir, 'work', 'shop');
  const registry = path.join(claudeDir, 'sessions');
  fs.mkdirSync(registry, { recursive: true });
  fs.writeFileSync(path.join(registry, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 'live-1', cwd, name: 'shop-1', kind: 'interactive', status: 'busy', statusUpdatedAt: 1000 }));
  const dead = await deadPid();
  fs.writeFileSync(path.join(registry, `${dead}.json`), JSON.stringify({ pid: dead, sessionId: 'crashed', cwd, status: 'busy' }));
  fs.writeFileSync(path.join(registry, `${process.pid}.deadbeef.key`), 'secret: never read'); // must be ignored
  const transcriptDir = path.join(claudeDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(transcriptDir, { recursive: true });
  fs.writeFileSync(path.join(transcriptDir, 'live-1.jsonl'), claudeTranscript);

  const src = new SessionsSource({ claudeDir });
  src.rescan();
  assert.equal(src.sessions.length, 1, 'the crashed session is left out');
  const s = src.sessions[0];
  assert.equal(s.agent, 'claude');
  assert.equal(s.status, 'working');
  assert.equal(s.title, 'Fix the flaky tests');
  assert.equal(s.project, 'shop');
  assert.equal(s.statusSince, 1000);
  assert.equal(s.recent.at(-1).text, 'Bash npm test --verbose');

  fs.writeFileSync(path.join(registry, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 'live-1', cwd, status: 'waiting', waitingFor: 'input needed' }));
  src.rescan();
  assert.equal(src.sessions[0].status, 'needs-you');
  assert.equal(src.sessions[0].waitingFor, 'input needed');
});

test('Codex sessions come from recent rollouts; an old "working" one reads as quiet', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'rollout-a.jsonl');
  fs.writeFileSync(file, codexHead + codexEvents([1, { type: 'task_started' }]));
  const now = Date.now();
  const codexUsage = { recentFiles: [{ file, mtimeMs: now - 1000, size: 1 }] };
  const src = new SessionsSource({ claudeDir: path.join(dir, 'no-claude'), codexUsage });
  src.rescan(now);
  assert.equal(src.sessions[0].agent, 'codex');
  assert.equal(src.sessions[0].status, 'working');
  codexUsage.recentFiles[0].mtimeMs = now - 25 * 60 * 1000;
  src.rescan(now);
  assert.equal(src.sessions[0].status, 'quiet');
  codexUsage.recentFiles[0].mtimeMs = now - 9 * 3600 * 1000;
  src.rescan(now);
  assert.equal(src.sessions.length, 0, 'not touched in 8 hours: not listed');
});

test('evidence: the session you typed into last, the folder its tools touched or a ticket you typed since', (t) => {
  const claudeDir = tempDir(t);
  const cwd = path.join(claudeDir, 'qa');
  const a480 = path.join(cwd, 'shop', 'test-cases', 'PROJ-480-checkout', 'evidence');
  const s9733 = path.join(cwd, 'shop', 'test-cases', 'WEB-9733-overtime', 'evidence');
  for (const d of [a480, s9733]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(a480, '01-start.png'), '');
  const registry = path.join(claudeDir, 'sessions');
  fs.mkdirSync(registry, { recursive: true });
  // Two live sessions in one folder: this process and the test runner.
  fs.writeFileSync(path.join(registry, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 'one', cwd, status: 'idle' }));
  fs.writeFileSync(path.join(registry, `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, sessionId: 'two', cwd, status: 'idle' }));
  const transcripts = path.join(claudeDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(transcripts, { recursive: true });
  const write = (id, ...entries) => fs.appendFileSync(path.join(transcripts, `${id}.jsonl`), jsonl(...entries));
  const typed = (s, text) => ({ type: 'user', timestamp: ts(s), origin: { kind: 'human' }, message: { role: 'user', content: text } });
  const tool = (s, input) => ({ type: 'assistant', timestamp: ts(s), message: { role: 'assistant', content: [{ type: 'tool_use', id: `t${s}`, name: 'Write', input }] } });

  const src = new SessionsSource({ claudeDir });
  src.rescan();
  assert.equal(src.evidence, null, 'nothing typed anywhere yet');

  write('one', typed(1, '/func PROJ-480'), tool(2, { file_path: path.join(a480, '02-error.png'), content: 'png' }));
  write('two', typed(5, 'hello'));
  src.rescan();
  assert.equal(src.evidence.sessionId, 'two', 'typed into last');
  assert.equal(src.evidence.folder, null, 'and it has no evidence folder');

  write('one', typed(9, 'are the screenshots there?'));
  src.rescan();
  assert.equal(src.evidence.sessionId, 'one');
  assert.equal(src.evidence.folder, a480, 'the folder its tools wrote to');
  assert.equal(src.evidence.label, 'PROJ-480');
  assert.equal(src.evidence.images, 1);

  write('one', typed(12, 'now test WEB-9733'));
  src.rescan();
  assert.equal(src.evidence.folder, s9733, 'a ticket typed after the last write wins');

  write('one', tool(13, { file_path: path.join(a480, '03-again.png') }));
  src.rescan();
  assert.equal(src.evidence.folder, a480, 'until the tools touch a folder again');

  write('two', { type: 'user', timestamp: ts(20), origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification>done</task-notification>' } });
  src.rescan();
  assert.equal(src.evidence.sessionId, 'one', 'a background task finishing is not you typing');
});

// One live session in a QA folder with an PROJ-480 evidence folder; returns
// where to write its transcript.
function qaSession(t, registry) {
  const claudeDir = tempDir(t);
  const cwd = path.join(claudeDir, 'qa');
  const a480 = path.join(cwd, 'shop', 'test-cases', 'PROJ-480-checkout', 'evidence');
  fs.mkdirSync(a480, { recursive: true });
  fs.mkdirSync(path.join(claudeDir, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 'qa-1', cwd, status: 'busy', ...registry }));
  const transcripts = path.join(claudeDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(transcripts, { recursive: true });
  return { claudeDir, cwd, a480, transcript: path.join(transcripts, 'qa-1.jsonl') };
}
const shots = (from, n) => Array.from({ length: n }, (_, i) => ({ type: 'user', timestamp: ts(from + i), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${from + i}`, content: 'x'.repeat(100 * 1024) }] } }));
const said = (s, text) => ({ type: 'user', timestamp: ts(s), origin: { kind: 'human' }, message: { role: 'user', content: text } });

test('evidence: a cockpit started late still finds what a session did before the tail', (t) => {
  const q = qaSession(t);
  // The evidence folder named early, then 300 KB of screenshots, then "continue" after an account switch.
  const named = { type: 'assistant', timestamp: ts(2), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'w', name: 'Write', input: { file_path: path.join(q.a480, '01.png') } }] } };
  fs.writeFileSync(q.transcript, jsonl(said(1, 'test it'), named, ...shots(3, 3), said(9, 'continue')));
  const src = new SessionsSource({ claudeDir: q.claudeDir });
  src.rescan();
  assert.equal(src.evidence.folder, q.a480);
  assert.equal(src.evidence.promptAt, Date.parse(ts(9)));
});

test('evidence: a prompt further back than the tail is still found', (t) => {
  const q = qaSession(t);
  fs.writeFileSync(q.transcript, jsonl(said(1, '/func PROJ-480'), ...shots(2, 3)));
  const src = new SessionsSource({ claudeDir: q.claudeDir });
  src.rescan();
  assert.equal(src.evidence?.sessionId, 'qa-1');
  assert.equal(src.evidence.promptAt, Date.parse(ts(1)));
  assert.equal(src.evidence.folder, q.a480, 'and the ticket typed with it');
});

test('bug report: the one the session named last, else the newest beside its evidence', (t) => {
  const q = qaSession(t, { name: 'Checkout PROJ-480' });
  const caseFolder = path.dirname(q.a480);
  const first = path.join(caseFolder, 'BUG-first.md');
  const second = path.join(caseFolder, 'BUG-second.md');
  for (const f of [first, second]) fs.writeFileSync(f, '');
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(second, past, past); // the older file, named last
  const wrote = (s, file) => ({ type: 'assistant', timestamp: ts(s), message: { role: 'assistant', content: [{ type: 'tool_use', id: `w${s}`, name: 'Write', input: { file_path: file, content: 'BUG-first.md' } }] } });
  const replied = (s, text) => ({ type: 'assistant', timestamp: ts(s), message: { role: 'assistant', content: [{ type: 'text', text }] } });

  fs.writeFileSync(q.transcript, jsonl(said(1, 'go')));
  const src = new SessionsSource({ claudeDir: q.claudeDir });
  src.rescan();
  assert.equal(src.evidence.report.file, first, 'named nowhere: the newest beside the evidence');

  fs.appendFileSync(q.transcript, jsonl(wrote(2, second)));
  src.rescan();
  assert.equal(src.evidence.report.file, second, 'the one its tools wrote');
  assert.equal(src.evidence.report.title, 'second');

  fs.appendFileSync(q.transcript, jsonl(replied(3, 'Both are filed; the first is `BUG-first.md`.')));
  src.rescan();
  assert.equal(src.evidence.report.file, first, 'a reply naming just the file, found in the case folder');
});

test('mode: test cases written after the last bug report switch the keys, reading them does not', (t) => {
  const q = qaSession(t, { name: 'Checkout PROJ-480' });
  const caseFolder = path.dirname(q.a480);
  const bug = path.join(caseFolder, 'BUG-first.md');
  const tc = path.join(caseFolder, 'TC1_Verify_x.csv');
  for (const f of [bug, tc, path.join(caseFolder, 'Create-Jira-Tests-PROJ-480.cmd')]) fs.writeFileSync(f, '');
  const use = (s, name, input) => ({ type: 'assistant', timestamp: ts(s), message: { role: 'assistant', content: [{ type: 'tool_use', id: `u${s}`, name, input }] } });
  const src = new SessionsSource({ claudeDir: q.claudeDir });

  fs.writeFileSync(q.transcript, jsonl(said(1, 'write it up'), use(2, 'Write', { file_path: bug, content: '' })));
  src.rescan();
  assert.equal(src.evidence.mode, 'report');

  fs.appendFileSync(q.transcript, jsonl(said(3, '/tcs PROJ-480'), use(4, 'Write', { file_path: tc, content: '' })));
  src.rescan();
  assert.equal(src.evidence.mode, 'cases');
  assert.equal(src.evidence.cases.count, 1);
  assert.equal(src.evidence.cases.cmd, path.join(caseFolder, 'Create-Jira-Tests-PROJ-480.cmd'));

  fs.appendFileSync(q.transcript, jsonl(use(5, 'Write', { file_path: bug, content: '' })));
  src.rescan();
  assert.equal(src.evidence.mode, 'report', 'a bug report written after them switches back');

  fs.appendFileSync(q.transcript, jsonl(said(6, '/func PROJ-480'), use(7, 'Read', { file_path: tc }), use(8, 'PowerShell', { command: `Get-Content "${tc}"` })));
  src.rescan();
  assert.equal(src.evidence.mode, 'report', 'reading the cases, by a tool or a shell command, is not new test cases');
});

test('bug reports of the latest output: what the last turn wrote or named, in the order its reply names them', (t) => {
  const q = qaSession(t, { name: 'WEB-9544 login page' });
  const caseFolder = path.dirname(q.a480);
  const quick = path.join(caseFolder, 'BUG-quick-approval-missed.md');
  const emails = path.join(caseFolder, 'BUG-emails-never-finish.md');
  const old = path.join(caseFolder, 'BUG-from-last-week.md');
  for (const f of [quick, emails, old]) fs.writeFileSync(f, '# x');
  const use = (s, name, input) => ({ type: 'assistant', timestamp: ts(s), message: { role: 'assistant', content: [{ type: 'tool_use', id: `u${s}`, name, input }] } });
  const reply = (s, text) => ({ type: 'assistant', timestamp: ts(s), message: { role: 'assistant', content: [{ type: 'text', text }] } });
  const names = (src) => src.evidence.reports.map((r) => path.basename(r.file));
  const src = new SessionsSource({ claudeDir: q.claudeDir });

  // As in the real session: one report a turn, and the second turn's reply names both.
  fs.writeFileSync(
    q.transcript,
    jsonl(
      said(1, 'run it'), use(2, 'Write', { file_path: old, content: '' }),
      said(3, 'next one'), use(4, 'Write', { file_path: quick, content: 'see BUG-from-last-week.md' }), reply(5, 'Written up as `BUG-quick-approval-missed.md`.'),
      said(6, 'why did you stop'), use(7, 'Read', { file_path: quick }), use(8, 'Write', { file_path: emails, content: '' }),
      reply(9, `Two bug reports:\n1. ${quick}\n2. ${emails}`),
    ),
  );
  src.rescan();
  assert.deepEqual(names(src), ['BUG-quick-approval-missed.md', 'BUG-emails-never-finish.md'], "the last reply's two, in its order; not last week's");

  fs.appendFileSync(q.transcript, jsonl(said(10, '/effort max'), said(11, 'thanks, looks good')));
  src.rescan();
  assert.deepEqual(names(src), ['BUG-quick-approval-missed.md', 'BUG-emails-never-finish.md'], 'turns with no bug output leave the set alone');

  fs.appendFileSync(q.transcript, jsonl(said(12, 'look at BUG-from-last-week.md again'), use(13, 'Read', { file_path: old })));
  src.rescan();
  assert.equal(names(src).length, 2, 'a report you typed or a tool only read is not output');

  fs.appendFileSync(q.transcript, jsonl(said(14, 'fix the title of the emails one'), use(15, 'Edit', { file_path: emails, old_string: 'a', new_string: 'b' }), reply(16, 'Fixed the title.')));
  src.rescan();
  assert.deepEqual(names(src), ['BUG-emails-never-finish.md'], 'the latest output is the one report it edited');
});

test('bug reports of the latest output survive a turn longer than the tail', (t) => {
  const q = qaSession(t);
  const caseFolder = path.dirname(q.a480);
  const one = path.join(caseFolder, 'BUG-one.md');
  const two = path.join(caseFolder, 'BUG-two.md');
  for (const f of [one, two]) fs.writeFileSync(f, '');
  const use = (s, file) => ({ type: 'assistant', timestamp: ts(s), message: { role: 'assistant', content: [{ type: 'tool_use', id: `w${s}`, name: 'Write', input: { file_path: file, content: '' } }] } });
  // The first report, then 300 KB of screenshots, then the second: the tail sees only the second.
  fs.writeFileSync(q.transcript, jsonl(said(1, '/func'), use(2, one), ...shots(3, 3), use(9, two)));
  const src = new SessionsSource({ claudeDir: q.claudeDir });
  src.rescan();
  assert.deepEqual(src.evidence.reports.map((r) => path.basename(r.file)).sort(), ['BUG-one.md', 'BUG-two.md']);
  fs.appendFileSync(q.transcript, jsonl(use(20, two)));
  src.rescan();
  assert.equal(src.evidence.reports.length, 2, 'a later read of the same turn keeps what the history read found');
});

test('evidence: the ticket in the name you gave the session, when its tools named no folder', (t) => {
  const q = qaSession(t, { name: 'Checkout flow rework v2 PROJ-480' });
  // A ticket typed since that has no evidence folder is passed over.
  fs.writeFileSync(q.transcript, jsonl(said(1, 'continue'), said(2, 'what about WEB-9820?')));
  const src = new SessionsSource({ claudeDir: q.claudeDir });
  src.rescan();
  assert.equal(src.evidence.folder, q.a480);
  assert.equal(src.evidence.name, 'Checkout flow rework v2 PROJ-480');
});

const session = (agent, id, cwd, status, lastActivityAt) => ({
  agent,
  id,
  cwd,
  project: cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop(),
  status,
  lastActivityAt,
  recent: [],
  file: 'x',
});

test('rows: one per folder, a pending approval marks its session and goes first', () => {
  const rows = groupSessions(
    [
      session('claude', 'a', 'D:\\Repos\\shop', 'your-turn', 5),
      session('codex', 'b', 'D:/Repos/shop/', 'working', 4), // same folder, other separators
      session('claude', 'c', 'D:\\Repos\\blog', 'your-turn', 9),
    ],
    [{ id: 'ap-1', sessionId: 'c' }],
  );
  assert.deepEqual(rows.map((r) => r.project), ['blog', 'shop']);
  assert.equal(rows[0].sessions[0].status, 'approval');
  assert.deepEqual(rows[0].sessions[0].approvalIds, ['ap-1']);
  assert.deepEqual(rows[1].sessions.map((x) => x.id), ['b', 'a'], 'same folder, working first');
  assert.equal('file' in rows[1].sessions[0], false, 'internal paths stay on the server');
});

test('folder case is ignored on Windows only', () => {
  const rows = groupSessions([session('claude', 'a', 'D:\\Repos\\shop', 'your-turn', 5), session('codex', 'b', 'd:\\repos\\shop', 'working', 4)], []);
  // Windows paths are case-insensitive; on macOS and Linux these are two folders.
  assert.equal(rows.length, process.platform === 'win32' ? 1 : 2);
});
