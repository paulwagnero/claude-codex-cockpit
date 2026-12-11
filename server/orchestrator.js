'use strict';
// The orchestrator: one short digest of every open session, written by Claude.
//
// When the sessions settle (a turn ends, a question comes up), it waits a few
// seconds for the others to settle too, then hands Claude what each session
// last said and gets back three things: what needs you, what only shows when
// the sessions are read together, and one line per session. That run has no
// tools at all: it reads what it is given and writes text back. It never
// approves, sends or posts anything.
//
// The one thing that reaches out is relay(): your own words, typed in the
// panel, passed word for word to every open Claude Code session with Claude
// Code's own ListAgents and SendMessage tools, and no other tool.
//
// Both runs are `claude -p` with no session saved, no settings, hooks or MCP
// servers loaded, so they don't show up as sessions in the panel and don't
// ask the panel for permission.

const { spawn } = require('child_process');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TAIL_BYTES = 768 * 1024;
const MAX_PROMPT = 700;
const MAX_REPLY = 1600;
const MAX_STEPS = 6;
const MAX_INBOX = 2;
const MAX_SESSIONS = 14;
const MAX_NOTE_BYTES = 6000; // per context file
const OPEN_MS = 12 * 3600 * 1000; // sessions quiet for longer are left out
const RUN_TIMEOUT_MS = 150_000;
const RELAY_TIMEOUT_MS = 240_000;
const MAX_RELAY = 1000;

const DIGEST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'needsYou', 'noticed', 'sessions'],
  properties: {
    summary: { type: 'string' },
    needsYou: {
      type: 'array',
      maxItems: 3,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['session', 'title', 'detail'],
        properties: { session: { type: 'string' }, title: { type: 'string' }, detail: { type: 'string' } },
      },
    },
    noticed: {
      type: 'array',
      maxItems: 3,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'text'],
        properties: { kind: { enum: ['clock', 'warning', 'link', 'lock'] }, text: { type: 'string' } },
      },
    },
    sessions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'state', 'line', 'short'],
        properties: { id: { type: 'string' }, state: { enum: ['you', 'working', 'parked', 'done'] }, line: { type: 'string' }, short: { type: 'string' } },
      },
    },
  },
};

const RELAY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['sentTo', 'failed'],
  properties: { sentTo: { type: 'array', items: { type: 'string' } }, failed: { type: 'array', items: { type: 'string' } } },
};

const DIGEST_PROMPT = `You are the orchestrator in a small desktop panel. One person runs several AI coding sessions at once (Claude Code and Codex windows), each on its own task. You read what each session last said and write the only summary they will read. They are busy and tired of long text. Be brief, concrete and right.

You get the time now and, for each session: its id, title, status and how long it has had it, the person's last message to it, its own last reply, its recent steps and any messages it got from other sessions. Sometimes shared notes follow, such as a board of who holds what.

Return:
- summary: one sentence of at most 14 words about everything that does not need them. Example: "The rest is running, or parked until Monday."
- needsYou: at most 3 things only the person can do, most urgent first: a question a session asked them, a sign-in, a decision, something to post or send. Each item: session (the id it belongs to, or "" if it spans several), title (at most 8 words, starting with a verb, like "Post the test results"), detail (at most 10 words: where it is, or what it unblocks). Never list progress, never list something the person already did or answered, and never list what a session itself plans or promised to do, such as a report it will send them.
- noticed: at most 3 things that only show when the sessions are read together: two sessions doing or drafting the same thing; one session doing what the person told another not to do; a time the person gave that a session will miss or run past; something shared that one session holds and another needs; a session waiting on another. kind is clock, warning, link or lock. One or two short sentences each. Leave it empty rather than state the obvious or repeat a needsYou item.
- sessions: one entry per session you were given, with the same id. state: "you" when it waits on the person, "working" when it is in the middle of a task, "parked" when it waits on something else (a date, another person, another session), "done" when its work is finished. line: at most 10 words on where it stands now, with the facts that matter (a verdict, a count, what it waits on). Do not repeat its title or ticket key, the panel already shows them. short: the same in at most 5 words, for a small button, such as "Writing the bug report" or "Waits for your sign-in".

Use only what the sessions say. Never guess. Speak to the person as "you", never by name. Plain words, none of the jargon they did not use themselves. No em dashes. Keep ticket keys, names and numbers exactly as written. Write times the way they are given, and never work out how long is left. Copy counts exactly: 40 of 43 run is not 40 of 43 passed.`;

const RELAY_PROMPT = `You are a relay. You pass one message, word for word, to every open Claude Code session on this computer. You never change the message, add to it, answer it or act on it. You use only ListAgents and SendMessage.`;

// Where the digest and relay runs work. A headless claude registers like any
// other session, so these must never show as windows: each digest would look
// like a change to the sessions and start the next one.
function ownDirs(home) {
  const base = home || os.tmpdir();
  return { work: path.join(base, 'orchestrator'), relay: path.join(base, 'cockpit-relay') };
}

function isOwnRun(home, cwd) {
  if (typeof cwd !== 'string' || !cwd) return false;
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const c = norm(cwd);
  return Object.values(ownDirs(home)).some((d) => c === norm(d) || c.startsWith(norm(d) + path.sep));
}

class Orchestrator extends EventEmitter {
  constructor({
    sessions,
    home,
    enabled = false,
    model = 'haiku',
    command = null,
    contextFiles = [],
    userName = 'the user',
    quietMs = 15_000,
    maxWaitMs = 90_000,
    minGapMs = 60_000,
    watched = () => true,
    log = () => {},
    run = null, // tests: replaces the claude process
  } = {}) {
    super();
    this.sessionsSource = sessions;
    this.enabled = Boolean(enabled);
    this.model = String(model || 'haiku');
    this.command = command || findClaude();
    this.contextFiles = Array.isArray(contextFiles) ? contextFiles.filter((f) => typeof f === 'string') : [];
    this.userName = String(userName || 'the user').slice(0, 60);
    this.quietMs = quietMs;
    this.maxWaitMs = maxWaitMs;
    this.minGapMs = minGapMs;
    this.watched = watched;
    this.log = log;
    this.runClaude = run || ((opts) => runClaude({ command: this.command, ...opts }));
    ({ work: this.workDir, relay: this.relayDir } = ownDirs(home));

    this.digest = null; // { at, summary, needsYou, noticed, lines }
    this.status = this.enabled ? 'idle' : 'off';
    this.error = null;
    this.lastFingerprint = null; // what the current digest was made from
    this.pendingSince = null;
    this.lastRunAt = 0;
    this.timer = null;
    this.running = false;
    this.relayState = { status: 'idle', at: null, sentTo: [], failed: [], error: null };
    this.relaying = false;
    this.onSessions = () => this.poke();
  }

  start() {
    if (!this.enabled) return;
    this.sessionsSource?.on?.('change', this.onSessions);
    this.poke();
  }

  stop() {
    this.sessionsSource?.off?.('change', this.onSessions);
    clearTimeout(this.timer);
    this.timer = null;
    this.stopped = true;
  }

  // Something may have changed: run once things are quiet for a moment.
  poke(now = Date.now()) {
    if (!this.enabled || this.stopped) return;
    const fp = this.fingerprint();
    if (fp === this.lastFingerprint || !this.watched()) {
      if (fp === this.lastFingerprint) this.pendingSince = null;
      return;
    }
    if (this.pendingSince === null) this.pendingSince = now;
    clearTimeout(this.timer);
    // Nothing on screen yet: don't wait for busy sessions to settle first.
    const first = this.digest === null;
    const quietAt = now + (first ? 0 : this.quietMs);
    const capAt = this.pendingSince + (first ? 0 : this.maxWaitMs);
    const gapAt = this.lastRunAt + this.minGapMs;
    const at = Math.max(Math.min(quietAt, capAt), gapAt);
    this.timer = setTimeout(() => this.runDigest(), Math.max(0, at - now));
    this.timer.unref?.();
  }

  // The panel's refresh button: now, whatever changed.
  refresh() {
    if (!this.enabled) return false;
    clearTimeout(this.timer);
    this.lastFingerprint = null;
    this.runDigest();
    return true;
  }

  // A session's status only counts once it settles: a working session's
  // activity time moves all the time and isn't a reason to run again.
  fingerprint() {
    const parts = this.openSessions().map((s) => `${s.agent}:${s.id}:${s.status}:${s.status === 'working' ? '' : s.lastActivityAt ?? ''}`);
    for (const f of this.contextFiles) {
      try {
        parts.push(`${f}:${fs.statSync(f).mtimeMs}`);
      } catch {}
    }
    return parts.sort().join('|');
  }

  openSessions(now = Date.now()) {
    const all = this.sessionsSource?.sessions ?? [];
    return all
      .filter((s) => s && s.id && now - (s.lastActivityAt ?? 0) < OPEN_MS)
      .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
      .slice(0, MAX_SESSIONS);
  }

  async runDigest() {
    if (this.running || this.stopped) return;
    const fp = this.fingerprint();
    const sessions = this.openSessions();
    this.pendingSince = null;
    if (!sessions.length) {
      this.lastFingerprint = fp;
      this.digest = null;
      this.setStatus('idle', null);
      return;
    }
    this.running = true;
    this.lastRunAt = Date.now();
    this.setStatus('thinking', null);
    const started = Date.now();
    try {
      const { input, ids } = buildInput(sessions, this.contextFiles, new Date());
      fs.mkdirSync(this.workDir, { recursive: true });
      const out = await this.runClaude({
        args: [...baseArgs(this.model), '--tools', '', '--system-prompt', DIGEST_PROMPT, '--json-schema', JSON.stringify(DIGEST_SCHEMA)],
        input,
        cwd: this.workDir,
        timeoutMs: RUN_TIMEOUT_MS,
      });
      this.digest = { at: Date.now(), ...cleanDigest(out, ids) };
      this.lastFingerprint = fp;
      this.setStatus('idle', null);
      this.log(`${clock()}  digest  ${sessions.length} sessions, ${this.digest.needsYou.length} need you (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    } catch (err) {
      this.lastFingerprint = fp; // don't retry the same input in a loop
      this.setStatus('error', shortError(err));
      this.log(`${clock()}  digest  failed: ${shortError(err)}`);
    } finally {
      this.running = false;
    }
    this.poke(); // something may have changed while it ran
  }

  setStatus(status, error) {
    this.status = status;
    this.error = error;
    this.emit('change');
  }

  // Your words, to every open Claude Code session. Resolves with who got it.
  async relay(text, now = new Date()) {
    const message = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!this.enabled) throw Object.assign(new Error('the orchestrator is off'), { status: 503 });
    if (!message) throw Object.assign(new Error('nothing to send'), { status: 400 });
    if (message.length > MAX_RELAY) throw Object.assign(new Error(`keep it under ${MAX_RELAY} characters`), { status: 400 });
    if (this.relaying) throw Object.assign(new Error('still sending the last one'), { status: 409 });
    this.relaying = true;
    this.relayState = { status: 'sending', at: Date.now(), sentTo: [], failed: [], error: null, text: message };
    this.emit('change');
    const stamp = `${now.toISOString().slice(11, 16)} UTC`;
    const line = `From ${this.userName}, typed in the cockpit panel at ${stamp} and sent to every open session: "${message}"`;
    const input = [
      'Pass this message on.',
      '',
      `1. Call ListAgents and read every page.`,
      `2. Call SendMessage once for every session it lists, except your own (its name starts with "cockpit-relay"), with exactly this text as the message:`,
      '',
      line,
      '',
      '3. Do nothing else. Return the names you sent it to in sentTo, and the names you could not send it to in failed.',
    ].join('\n');
    try {
      fs.mkdirSync(this.relayDir, { recursive: true });
      const out = await this.runClaude({
        args: [...baseArgs(this.model), '--tools', 'ListAgents,SendMessage', '--allowedTools', 'ListAgents,SendMessage', '--system-prompt', RELAY_PROMPT, '--json-schema', JSON.stringify(RELAY_SCHEMA)],
        input,
        cwd: this.relayDir,
        timeoutMs: RELAY_TIMEOUT_MS,
      });
      const names = (v) => (Array.isArray(v) ? v.filter((n) => typeof n === 'string').map((n) => clip(n, 120)).slice(0, 40) : []);
      this.relayState = { status: 'done', at: Date.now(), sentTo: names(out?.sentTo), failed: names(out?.failed), error: null, text: message };
      this.log(`${clock()}  relay   sent to ${this.relayState.sentTo.length}, failed ${this.relayState.failed.length}`);
      return this.relayState;
    } catch (err) {
      this.relayState = { status: 'error', at: Date.now(), sentTo: [], failed: [], error: shortError(err), text: message };
      this.log(`${clock()}  relay   failed: ${shortError(err)}`);
      throw err;
    } finally {
      this.relaying = false;
      this.emit('change');
    }
  }

  view() {
    return {
      enabled: this.enabled,
      model: this.model,
      status: this.status,
      error: this.error,
      stale: this.enabled && this.digest !== null && this.fingerprint() !== this.lastFingerprint,
      digest: this.digest,
      relay: this.relayState,
    };
  }
}

function baseArgs(model) {
  // No transcript (it would show up as a session), no settings (no hooks, so
  // no permission requests to the panel), no MCP servers.
  return ['-p', '--model', model, '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config', '--output-format', 'json'];
}

// The installers put claude in ~/.local/bin; an app started from the Start
// menu doesn't always have that on its PATH.
function findClaude() {
  const name = process.platform === 'win32' ? 'claude.exe' : 'claude';
  for (const dir of [path.join(os.homedir(), '.local', 'bin'), path.join(os.homedir(), '.claude', 'local')]) {
    const f = path.join(dir, name);
    if (fs.existsSync(f)) return f;
  }
  return 'claude';
}

function runClaude({ command, args, input, cwd, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    // Started from inside a Claude Code session (or the Electron app): don't
    // pass that session's identity, effort or IDE link to the child.
    for (const k of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_EFFORT_LEVEL', 'ELECTRON_RUN_AS_NODE']) delete env[k];
    // With thinking on, Haiku spent over two minutes on one digest; with it
    // off, about eight seconds, and the digest reads the same.
    env.MAX_THINKING_TOKENS = '0';
    let child;
    try {
      child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      return reject(err);
    }
    let out = '';
    let errText = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (out.length < 4_000_000 ? (out += d) : null));
    child.stderr.on('data', (d) => (errText.length < 20_000 ? (errText += d) : null));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`no answer in ${Math.round(timeoutMs / 1000)} s`));
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err.code === 'ENOENT' ? new Error(`claude not found (${command})`) : err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let res;
      try {
        res = JSON.parse(out);
      } catch {
        return reject(new Error(firstLine(errText) || firstLine(out) || `claude exited with ${code}`));
      }
      if (res.is_error) return reject(new Error(firstLine(String(res.result || res.subtype || 'claude reported an error'))));
      if (res.structured_output && typeof res.structured_output === 'object') return resolve(res.structured_output);
      try {
        resolve(JSON.parse(res.result));
      } catch {
        reject(new Error('the answer was not in the expected shape'));
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

// ---- what Claude reads ----

function buildInput(sessions, contextFiles, now) {
  const ids = new Map(); // short id -> session
  const blocks = sessions.map((s) => {
    let short = String(s.id).slice(0, 8);
    while (ids.has(short)) short += 'x';
    ids.set(short, s);
    const t = s.agent === 'claude' && s.file ? readClaudeTail(s.file) : null;
    const lines = [`[${short}] ${JSON.stringify(s.title || s.name || s.project || 'untitled')} · ${s.agent} · folder ${s.project || s.cwd || 'unknown'}`];
    const since = s.statusSince ?? s.lastActivityAt;
    lines.push(`status: ${STATUS_WORDS[s.status] || s.status}${since ? ` for ${ago(now - since)}` : ''}${s.waitingFor ? ` (waiting for: ${s.waitingFor})` : ''}`);
    if (t) {
      if (t.prompt) lines.push(`the person said (${hhmm(t.prompt.at)}): ${t.prompt.text}`);
      if (t.reply) lines.push(`it said last (${hhmm(t.reply.at)}): ${t.reply.text}`);
      if (t.steps.length) lines.push(`recent steps: ${t.steps.join('; ')}`);
      for (const m of t.inbox) lines.push(`message from another session (${hhmm(m.at)}): ${m.text}`);
    } else {
      for (const r of s.recent ?? []) lines.push(`${RECENT_WORDS[r.kind] || r.kind}: ${clip(r.text, 400)}`);
    }
    return lines.join('\n');
  });
  const notes = [];
  for (const f of contextFiles) {
    try {
      const text = fs.readFileSync(f, 'utf8');
      notes.push(`Shared notes from ${path.basename(f)}:\n${text.length > MAX_NOTE_BYTES ? `${text.slice(0, MAX_NOTE_BYTES)}\n(cut)` : text}`);
    } catch {}
  }
  const local = now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const head = `Now: ${now.toUTCString().slice(0, 16)}, ${now.toISOString().slice(11, 16)} UTC (${local} local time).\n${sessions.length} sessions:`;
  return { input: [head, ...blocks, ...notes].join('\n\n'), ids };
}

const STATUS_WORDS = {
  working: 'working',
  'needs-you': 'waiting on the person',
  approval: 'waiting for a permission answer',
  'your-turn': 'finished its turn',
  interrupted: 'interrupted',
  quiet: 'quiet',
};
const RECENT_WORDS = { you: 'the person said', agent: 'it said', tool: 'step', note: 'note' };

// Wrappers Claude Code puts around things that aren't the person's words.
const NOISE = /^<(local-command-|system-reminder|bash-|user-memory-input|command-message|task-notification|cross-session-message)/;

function readClaudeTail(file) {
  let text;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - TAIL_BYTES);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  return parseClaudeTail(text);
}

function parseClaudeTail(text) {
  let prompt = null;
  let reply = null;
  const steps = [];
  const inbox = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.isSidechain || e.isMeta || !e.message) continue;
    const at = Date.parse(e.timestamp);
    const content = e.message.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    if (e.type === 'user') {
      if (blocks.some((b) => b?.type === 'tool_result')) continue;
      const said = blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n').trim();
      if (!said) continue;
      const cross = /^<cross-session-message\b([^>]*)>([\s\S]*?)(<\/cross-session-message>|$)/.exec(said);
      if (cross) {
        const from = /from="([^"]*)"/.exec(cross[1]);
        inbox.push({ at, text: clip(`${from ? `${from[1]}: ` : ''}${cross[2].trim()}`, 300) });
        continue;
      }
      if (said.startsWith('[Request interrupted')) continue;
      const command = /^<command-name>([^<]*)<\/command-name>/.exec(said);
      const typed = e.origin ? e.origin.kind === 'human' : Boolean(command) || !NOISE.test(said);
      if (!typed) continue;
      const args = command && /<command-args>([^<]*)<\/command-args>/.exec(said);
      const words = command ? `${command[1]} ${args ? args[1] : ''}` : said;
      prompt = { at, text: clip(stripReminders(words), MAX_PROMPT) };
    } else if (e.type === 'assistant') {
      for (const b of blocks) {
        if (b?.type === 'text' && b.text?.trim()) reply = { at, text: clip(b.text.trim(), MAX_REPLY) };
        else if (b?.type === 'tool_use') steps.push(stepLine(b.name, b.input));
      }
    }
  }
  return { prompt, reply, steps: steps.slice(-MAX_STEPS), inbox: inbox.slice(-MAX_INBOX) };
}

// What a step was for, not the raw command: a Bash call's own description.
function stepLine(name, input) {
  const i = input && typeof input === 'object' ? input : {};
  const said = i.description || i.prompt?.slice?.(0, 80) || i.subject;
  if (typeof said === 'string' && said.trim()) return clip(`${name}: ${said.trim()}`, 120);
  const file = i.file_path || i.path || i.notebook_path;
  if (typeof file === 'string') return clip(`${name} ${path.basename(file)}`, 120);
  if (typeof i.command === 'string') return clip(`${name}: ${i.command}`, 100);
  if (typeof i.pattern === 'string') return clip(`${name} ${i.pattern}`, 100);
  return name;
}

function stripReminders(s) {
  return s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ').replace(/\s+/g, ' ').trim();
}

// ---- what comes back ----

function cleanDigest(out, ids) {
  const o = out && typeof out === 'object' ? out : {};
  const full = (short) => ids.get(String(short ?? '').replace(/^\[|\]$/g, '').trim()) ?? null;
  const needsYou = (Array.isArray(o.needsYou) ? o.needsYou : []).slice(0, 3).map((n) => {
    const s = full(n?.session);
    return { session: s ? `${s.agent}:${s.id}` : null, title: clip(n?.title, 90), detail: clip(n?.detail, 110) };
  }).filter((n) => n.title);
  const noticed = (Array.isArray(o.noticed) ? o.noticed : []).slice(0, 3).map((n) => ({
    kind: ['clock', 'warning', 'link', 'lock'].includes(n?.kind) ? n.kind : 'link',
    text: clip(n?.text, 260),
  })).filter((n) => n.text);
  const lines = {};
  for (const x of Array.isArray(o.sessions) ? o.sessions : []) {
    const s = full(x?.id);
    if (!s) continue;
    lines[`${s.agent}:${s.id}`] = { state: ['you', 'working', 'parked', 'done'].includes(x.state) ? x.state : 'you', line: clip(x.line, 110), short: clip(x.short, 48) };
  }
  return { summary: clip(o.summary, 140), needsYou, noticed, lines };
}

// ---- small helpers ----

function clip(s, n) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
}

function firstLine(s) {
  return String(s ?? '').trim().split('\n')[0].slice(0, 200);
}

function shortError(err) {
  return clip(err?.message || String(err), 160);
}

function hhmm(at) {
  return Number.isFinite(at) ? `${new Date(at).toISOString().slice(11, 16)} UTC` : 'time unknown';
}

function ago(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 1) return 'under a minute';
  if (m < 90) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 36 ? `${h} h` : `${Math.round(h / 24)} days`;
}

function clock() {
  return new Date().toTimeString().slice(0, 8);
}

module.exports = { Orchestrator, ownDirs, isOwnRun, runClaude, buildInput, parseClaudeTail, cleanDigest, stepLine, DIGEST_SCHEMA, RELAY_SCHEMA };
