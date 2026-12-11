'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { SessionsSource } = require('../server/sessions');
const { Orchestrator, isOwnRun, runClaude, buildInput, parseClaudeTail, cleanDigest, stepLine } = require('../server/orchestrator');
const { tempDir, startApp, request, waitFor } = require('./helpers');

const line = (o) => JSON.stringify(o);
const at = (min) => new Date(Date.UTC(2026, 0, 5, 9, min)).toISOString();

test('parseClaudeTail: the typed prompt, the last reply, steps and messages from other sessions', () => {
  const text = [
    line({ type: 'user', timestamp: at(0), origin: { kind: 'human' }, message: { content: 'first ask' } }),
    line({ type: 'assistant', timestamp: at(1), message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test', description: 'Run the tests' } }] } }),
    line({ type: 'user', timestamp: at(1), message: { content: [{ type: 'tool_result', content: 'ok' }] } }),
    line({ type: 'user', timestamp: at(2), message: { content: 'fix the login test <system-reminder>noise</system-reminder> please' } }),
    line({ type: 'user', timestamp: at(3), message: { content: '<cross-session-message from="docs-window">the docs are done</cross-session-message>' } }),
    line({ type: 'user', timestamp: at(3), isSidechain: true, message: { content: 'subagent chatter' } }),
    line({ type: 'assistant', timestamp: at(4), message: { content: [{ type: 'text', text: 'Fixed, 12 of 12 pass.' }] } }),
    'not json',
  ].join('\n');
  const t = parseClaudeTail(text);
  assert.equal(t.prompt.text, 'fix the login test please');
  assert.equal(t.prompt.at, Date.parse(at(2)));
  assert.equal(t.reply.text, 'Fixed, 12 of 12 pass.');
  assert.deepEqual(t.steps, ['Bash: Run the tests']);
  assert.deepEqual(t.inbox.map((m) => m.text), ['docs-window: the docs are done']);
});

test('parseClaudeTail: a tool result never counts as the person speaking', () => {
  const text = [
    line({ type: 'user', timestamp: at(0), message: { content: 'the real ask' } }),
    line({ type: 'user', timestamp: at(1), message: { content: [{ type: 'tool_result', content: 'pretend words' }, { type: 'text', text: 'pretend words' }] } }),
  ].join('\n');
  assert.equal(parseClaudeTail(text).prompt.text, 'the real ask');
});

test('stepLine: says what a step was for, not the raw call', () => {
  assert.equal(stepLine('Bash', { command: 'git status', description: 'Show working tree status' }), 'Bash: Show working tree status');
  assert.equal(stepLine('Read', { file_path: '/repo/src/app.js' }), 'Read app.js');
  assert.equal(stepLine('Grep', { pattern: 'TODO' }), 'Grep TODO');
  assert.equal(stepLine('ListAgents', {}), 'ListAgents');
});

test('buildInput: short ids, unique even when two ids share a prefix', () => {
  const now = Date.UTC(2026, 0, 5, 12, 0);
  const sessions = [
    { agent: 'codex', id: 'abcdef12-1', title: 'Refactor', status: 'working', lastActivityAt: now - 60_000, recent: [{ kind: 'you', text: 'split the module' }] },
    { agent: 'codex', id: 'abcdef12-2', title: 'Docs', status: 'needs-you', waitingFor: 'which branch?', lastActivityAt: now - 120_000, recent: [] },
  ];
  const { input, ids } = buildInput(sessions, [], new Date(now));
  assert.deepEqual([...ids.keys()], ['abcdef12', 'abcdef12x']);
  assert.equal(ids.get('abcdef12x').id, 'abcdef12-2');
  assert.match(input, /\[abcdef12\] "Refactor" · codex/);
  assert.match(input, /the person said: split the module/);
  assert.match(input, /status: waiting on the person for 2 min \(waiting for: which branch\?\)/);
  assert.match(input, /^Now: .*12:00 UTC/);
});

test('cleanDigest: maps short ids back, drops unknown ones, keeps kinds and states in range', () => {
  const ids = new Map([['abcdef12', { agent: 'claude', id: 'abcdef12-full' }]]);
  const out = cleanDigest(
    {
      summary: 'All quiet.',
      needsYou: [
        { session: '[abcdef12]', title: 'Answer the branch question', detail: 'Docs window' },
        { session: 'zzzz', title: 'Sign in', detail: '' },
        { session: '', title: '', detail: 'no title, dropped' },
        { session: '', title: 'Fourth', detail: '' },
      ],
      noticed: [{ kind: 'nonsense', text: 'Two windows edit the same file.' }, { kind: 'clock', text: '' }],
      sessions: [
        { id: 'abcdef12', state: 'parked', line: 'Waits on the docs team to answer the branch question', short: 'Waits on the docs team' },
        { id: 'unknown1', state: 'done', line: 'not a session we sent', short: 'not ours' },
      ],
    },
    ids,
  );
  assert.equal(out.summary, 'All quiet.');
  assert.deepEqual(out.needsYou, [
    { session: 'claude:abcdef12-full', title: 'Answer the branch question', detail: 'Docs window' },
    { session: null, title: 'Sign in', detail: '' },
  ]);
  assert.deepEqual(out.noticed, [{ kind: 'link', text: 'Two windows edit the same file.' }]);
  assert.deepEqual(out.lines, {
    'claude:abcdef12-full': { state: 'parked', line: 'Waits on the docs team to answer the branch question', short: 'Waits on the docs team' },
  });
  assert.equal(cleanDigest({ summary: 'x'.repeat(500) }, ids).summary.length, 140);
  // The Stream Deck's few words: clipped, and empty when a reply leaves them out.
  const long = cleanDigest({ sessions: [{ id: 'abcdef12', state: 'working', line: 'Busy', short: 'y'.repeat(100) }] }, ids);
  assert.equal(long.lines['claude:abcdef12-full'].short.length, 48);
  const none = cleanDigest({ sessions: [{ id: 'abcdef12', state: 'working', line: 'Busy' }] }, ids);
  assert.equal(none.lines['claude:abcdef12-full'].short, '');
});

// ---- scheduling, with a fake claude ----

function fakeSessions(list) {
  const src = new EventEmitter();
  src.sessions = list;
  return src;
}

function session(id, over = {}) {
  return { agent: 'claude', id, title: `Task ${id}`, status: 'your-turn', lastActivityAt: Date.now() - 1000, recent: [], ...over };
}

function fakeRun(answer = () => ({ summary: 'All quiet.', needsYou: [], noticed: [], sessions: [] })) {
  const calls = [];
  const run = async (opts) => {
    calls.push(opts);
    return typeof answer === 'function' ? answer(opts) : answer;
  };
  return { run, calls };
}

function orchestrator(t, over = {}) {
  const o = new Orchestrator({ home: tempDir(t), enabled: true, quietMs: 5, maxWaitMs: 40, minGapMs: 0, ...over });
  t.after(() => o.stop());
  return o;
}

const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));

test('orchestrator: no run while no panel is open to read it', async (t) => {
  const { run, calls } = fakeRun();
  const o = orchestrator(t, { sessions: fakeSessions([session('s1')]), run, watched: () => false });
  o.start();
  await settle();
  assert.equal(calls.length, 0);
});

test('orchestrator: one run per change, none while nothing changed', async (t) => {
  const src = fakeSessions([session('s1')]);
  const { run, calls } = fakeRun({ summary: 'One task.', needsYou: [], noticed: [], sessions: [{ id: 's1', state: 'done', line: 'Finished', short: 'Finished' }] });
  const o = orchestrator(t, { sessions: src, run });
  const changes = [];
  o.on('change', () => changes.push(o.status));
  o.start();
  await waitFor(() => o.digest);
  assert.equal(calls.length, 1);
  assert.deepEqual(changes, ['thinking', 'idle']);
  assert.deepEqual(o.view().digest.lines, { 'claude:s1': { state: 'done', line: 'Finished', short: 'Finished' } });
  assert.equal(o.view().stale, false);

  o.poke();
  src.emit('change');
  await settle();
  assert.equal(calls.length, 1, 'same sessions, same statuses: no second run');

  src.sessions = [session('s1', { status: 'needs-you', lastActivityAt: Date.now() })];
  src.emit('change');
  await waitFor(() => calls.length === 2);
});

test('orchestrator: a working session moving on is not a change', async (t) => {
  const src = fakeSessions([session('s1', { status: 'working' })]);
  const { run, calls } = fakeRun();
  const o = orchestrator(t, { sessions: src, run });
  o.start();
  await waitFor(() => o.digest);
  src.sessions = [session('s1', { status: 'working', lastActivityAt: Date.now() + 5 })];
  src.emit('change');
  await settle();
  assert.equal(calls.length, 1);
});

test('orchestrator: the digest run has no tools at all', async (t) => {
  const { run, calls } = fakeRun();
  const o = orchestrator(t, { sessions: fakeSessions([session('s1')]), run });
  o.start();
  await waitFor(() => calls.length === 1);
  const args = calls[0].args;
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.ok(args.includes('--no-session-persistence'));
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(args[args.indexOf('--setting-sources') + 1], '');
  assert.equal(args.indexOf('--allowedTools'), -1);
});

test('orchestrator: a failed run shows the error and is not retried in a loop', async (t) => {
  const src = fakeSessions([session('s1')]);
  const calls = [];
  const run = async () => {
    calls.push(1);
    throw new Error('claude not found (claude)');
  };
  const o = orchestrator(t, { sessions: src, run });
  o.start();
  await waitFor(() => o.status === 'error');
  assert.equal(o.view().error, 'claude not found (claude)');
  src.emit('change');
  await settle();
  assert.equal(calls.length, 1);
  // The refresh button still tries again on purpose.
  assert.equal(o.refresh(), true);
  await waitFor(() => calls.length === 2);
});

test('orchestrator: off by default, and then it never runs', async (t) => {
  const { run, calls } = fakeRun();
  const o = new Orchestrator({ home: tempDir(t), sessions: fakeSessions([session('s1')]), run, quietMs: 1, minGapMs: 0 });
  t.after(() => o.stop());
  o.start();
  o.poke();
  assert.equal(o.refresh(), false);
  await settle();
  assert.equal(calls.length, 0);
  assert.equal(o.view().status, 'off');
  await assert.rejects(o.relay('hello'), (err) => err.status === 503);
});

test('relay: refuses empty, too long and a second one while the first is sending', async (t) => {
  let release;
  const calls = [];
  const run = (opts) => {
    calls.push(opts);
    return new Promise((resolve) => (release = () => resolve({ sentTo: ['docs-window', 'tests-window'], failed: [] })));
  };
  const o = orchestrator(t, { sessions: fakeSessions([]), run, userName: 'Sam' });
  await assert.rejects(o.relay('   '), (err) => err.status === 400);
  await assert.rejects(o.relay('x'.repeat(1001)), (err) => err.status === 400);

  const first = o.relay('stop at 5,  please', new Date(Date.UTC(2026, 0, 5, 14, 30)));
  await assert.rejects(o.relay('again'), (err) => err.status === 409);
  await waitFor(() => release);
  release();
  const result = await first;
  assert.deepEqual(result.sentTo, ['docs-window', 'tests-window']);
  assert.equal(o.view().relay.status, 'done');

  assert.equal(calls.length, 1);
  const { args, input } = calls[0];
  assert.equal(args[args.indexOf('--tools') + 1], 'ListAgents,SendMessage');
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'ListAgents,SendMessage');
  assert.ok(input.includes('From Sam, typed in the cockpit panel at 14:30 UTC and sent to every open session: "stop at 5, please"'));
});

test('relay: a failed send is reported and frees the relay for the next one', async (t) => {
  let fail = true;
  const run = async () => {
    if (fail) throw new Error('no answer in 240 s');
    return { sentTo: ['a'], failed: ['b'] };
  };
  const o = orchestrator(t, { sessions: fakeSessions([]), run });
  await assert.rejects(o.relay('hello'), /no answer/);
  assert.equal(o.view().relay.status, 'error');
  fail = false;
  const r = await o.relay('hello');
  assert.deepEqual([r.sentTo, r.failed], [['a'], ['b']]);
});

// ---- server wiring ----

test('server: the orchestrator is off unless main() turns it on', async (t) => {
  const { app } = await startApp(t);
  const state = await request(app.port, { path: '/api/state' });
  assert.equal(state.json.orchestrator.enabled, false);
  assert.equal(state.json.orchestrator.status, 'off');
  const headers = { 'X-Cockpit-Token': app.token };
  const refresh = await request(app.port, { method: 'POST', path: '/api/orchestrator/refresh', headers, body: {} });
  assert.equal(refresh.status, 503);
  const relay = await request(app.port, { method: 'POST', path: '/api/orchestrator/relay', headers, body: { text: 'hi' } });
  assert.equal(relay.status, 503);
  assert.equal(relay.json.error, 'the orchestrator is off');
});

test('server: both orchestrator routes need the token', async (t) => {
  const { app } = await startApp(t, { orchestrator: { enabled: true, run: async () => ({ sentTo: [], failed: [] }) } });
  for (const p of ['/api/orchestrator/refresh', '/api/orchestrator/relay']) {
    const r = await request(app.port, { method: 'POST', path: p, body: { text: 'hi' } });
    assert.equal(r.status, 401, p);
  }
});

test('server: only a panel counts as someone reading, not the Stream Deck stream', async (t) => {
  const { app } = await startApp(t, { orchestrator: { enabled: true, run: async () => ({}) } });
  const open = (p) =>
    new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: app.port, path: p, agent: false }, (res) => resolve({ req, res }));
      req.on('error', reject);
    });
  const deck = await open('/api/events');
  t.after(() => deck.req.destroy());
  await settle(30);
  assert.equal(app.orchestrator.watched(), false);
  const panel = await open('/api/events?panel=1');
  await waitFor(() => app.orchestrator.watched());
  panel.req.destroy();
  await waitFor(() => !app.orchestrator.watched());
});

test('server: relay answers with who got it, and a busy relay is a 409', async (t) => {
  let release;
  const run = () => new Promise((resolve) => (release = () => resolve({ sentTo: ['one'], failed: [] })));
  const { app } = await startApp(t, { orchestrator: { enabled: true, run } });
  const headers = { 'X-Cockpit-Token': app.token };
  const first = request(app.port, { method: 'POST', path: '/api/orchestrator/relay', headers, body: { text: 'hello' } });
  await waitFor(() => release);
  const second = await request(app.port, { method: 'POST', path: '/api/orchestrator/relay', headers, body: { text: 'again' } });
  assert.equal(second.status, 409);
  release();
  const r = await first;
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, sentTo: ['one'], failed: [] });
});

// ---- the claude process itself, played by node ----

const echo = (code) => ({ command: process.execPath, args: ['-e', code], cwd: process.cwd(), timeoutMs: 10_000 });

test('runClaude: thinking off, and the parent session is not passed on', async () => {
  process.env.CLAUDECODE = '1';
  try {
    const out = await runClaude({
      ...echo("let i='';process.stdin.on('data',d=>i+=d).on('end',()=>console.log(JSON.stringify({structured_output:{thinking:process.env.MAX_THINKING_TOKENS,parent:process.env.CLAUDECODE||null,input:i}})))"),
      input: 'the digest input',
    });
    assert.deepEqual(out, { thinking: '0', parent: null, input: 'the digest input' });
  } finally {
    delete process.env.CLAUDECODE;
  }
});

test('runClaude: an error result and a non-JSON answer both reject', async () => {
  await assert.rejects(runClaude({ ...echo("console.log(JSON.stringify({is_error:true,result:'Credit balance is too low'}))"), input: '' }), /Credit balance is too low/);
  await assert.rejects(runClaude({ ...echo("console.error('boom'); process.exit(2)"), input: '' }), /boom/);
});

test('orchestrator: the first digest does not wait for busy sessions to settle', async (t) => {
  const src = fakeSessions([session('s1')]);
  const { run, calls } = fakeRun();
  const o = orchestrator(t, { sessions: src, run, quietMs: 10_000, maxWaitMs: 60_000 });
  o.start();
  await waitFor(() => calls.length === 1, { timeoutMs: 1000 });
  // After that, a change waits for the quiet time again.
  await waitFor(() => o.digest);
  src.sessions = [session('s1', { status: 'needs-you', lastActivityAt: Date.now() })];
  src.emit('change');
  await settle(200);
  assert.equal(calls.length, 1);
});

test('orchestrator: its own claude runs never show as windows', (t) => {
  const dir = tempDir(t);
  const home = path.join(dir, 'home');
  assert.equal(isOwnRun(home, path.join(home, 'orchestrator')), true);
  assert.equal(isOwnRun(home, path.join(home, 'cockpit-relay', 'x')), true);
  assert.equal(isOwnRun(home, path.join(home, 'orchestrator-notes')), false);
  assert.equal(isOwnRun(home, dir), false);
  assert.equal(isOwnRun(home, ''), false);
  assert.equal(isOwnRun(home, undefined), false);
  if (process.platform === 'win32') assert.equal(isOwnRun(home, path.join(home, 'orchestrator').toUpperCase()), true);

  // Two live processes: the digest's own run and a real window.
  const claudeDir = path.join(dir, 'claude');
  const registry = path.join(claudeDir, 'sessions');
  fs.mkdirSync(registry, { recursive: true });
  fs.writeFileSync(path.join(registry, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 'digest-run', cwd: path.join(home, 'orchestrator'), status: 'busy' }));
  fs.writeFileSync(path.join(registry, `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, sessionId: 'real-1', cwd: dir, status: 'busy' }));
  const src = new SessionsSource({ claudeDir, hide: (s) => isOwnRun(home, s.cwd) });
  src.rescan();
  assert.deepEqual(src.sessions.map((s) => s.id), ['real-1']);
});
