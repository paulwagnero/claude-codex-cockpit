'use strict';
// Open Claude Code and Codex sessions with a status and the last few things
// said or done in each.
//
// Claude Code keeps a registry of running sessions, ~/.claude/sessions/<pid>.json,
// with its own status: "busy", "idle", or "waiting" plus waitingFor (a dialog,
// "input needed", ...). Its transcript supplies the title and the messages.
// Codex has no registry. Its rollout log carries the turn lifecycle
// (task_started, task_complete, turn_aborted) and the messages, so a Codex
// session counts as open while its rollout has been written recently.

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const { describeRequest, projectName } = require('./describe-request');
const {
  evidenceFolders,
  caseFolders,
  describeCases,
  reportFiles,
  resolveReport,
  newestReport,
  describeReport,
  ticketsIn,
  findTicketFolder,
  describeFolder,
} = require('./evidence');

const TAIL_BYTES = 256 * 1024;
// Once per session, the first time the cockpit sees it: the whole transcript,
// for the Evidence key. A session's screenshots fill the 256 KB tail within a
// turn, and the evidence folder it uses may have been named hours earlier.
const HISTORY_BYTES = 64 * 1024 * 1024;
const RECENT_ITEMS = 4;
const MAX_TEXT = 400;
const CODEX_OPEN_MS = 8 * 3600 * 1000; // rollout written in the last 8 h
const CODEX_QUIET_MS = 20 * 60 * 1000; // "working" with no writes for 20 min: probably closed

// Status vocabulary shared with the panel:
//   working      the agent is running
//   needs-you    the tool is waiting on a dialog or question (waitingFor says which)
//   your-turn    the turn is done; it waits for your next prompt
//   interrupted  the last turn was stopped
//   quiet        nothing written for a long while; may be closed
// ("approval" is layered on in the server when a hook is waiting.)

class SessionsSource extends EventEmitter {
  constructor({ claudeDir, codexUsage = null, rescanMs = 2000, hide = null }) {
    super();
    this.claudeDir = claudeDir;
    this.codexUsage = codexUsage;
    this.rescanMs = rescanMs;
    this.hide = typeof hide === 'function' ? hide : () => false; // sessions the cockpit started itself
    this.parsed = new Map(); // file -> { mtimeMs, size, value }
    this.transcripts = new Map(); // Claude sessionId -> transcript path
    // session id -> { promptAt, evidence, ticket }: kept after the tail window
    // has moved past them, so a long turn doesn't lose your last prompt.
    this.hints = new Map();
    this.historyRead = new Set(); // files read whole once, see HISTORY_BYTES
    this.evidenceIndex = new Map(); // cwd -> its evidence folders, see findTicketFolder
    this.sessions = [];
    this.evidence = null;
    this.key = '[]';
  }

  start() {
    this.rescan();
    this.timer = setInterval(() => this.rescan(), this.rescanMs);
  }

  stop() {
    clearInterval(this.timer);
  }

  rescan(now = Date.now()) {
    const sessions = [...this.claudeSessions(), ...this.codexSessions(now)].filter((s) => !this.hide(s));
    const seen = new Set(sessions.map((s) => s.file).filter(Boolean));
    for (const file of [...this.parsed.keys()]) if (!seen.has(file)) this.parsed.delete(file);
    for (const file of [...this.historyRead]) if (!seen.has(file)) this.historyRead.delete(file);
    const open = new Set(sessions.map((s) => s.id));
    for (const id of [...this.hints.keys()]) if (!open.has(id)) this.hints.delete(id);
    // A new screenshot changes the evidence but not the sessions: both count.
    const evidence = this.activeEvidence(sessions, now);
    const key = JSON.stringify([sessions, evidence]);
    if (key !== this.key) {
      this.key = key;
      this.sessions = sessions;
      this.evidence = evidence;
      this.emit('change', sessions);
    }
  }

  // remember(), after reading the whole transcript once: a cockpit started
  // late (or restarted) still knows what each session did before.
  rememberAll(id, t, file, parseHistory) {
    if (file && !this.historyRead.has(file)) {
      this.historyRead.add(file);
      this.remember(id, parseHistory(file));
    }
    return this.remember(id, t);
  }

  // What a transcript says about prompts, evidence and tickets, merged with
  // what earlier reads of it said: the newest of each wins.
  remember(id, t) {
    const was = this.hints.get(id) ?? {};
    const newer = (a, b) => (!a ? b : !b ? a : b.at >= a.at ? b : a);
    const hint = {
      promptAt: Math.max(was.promptAt ?? 0, t?.promptAt ?? 0) || null,
      evidence: newer(was.evidence, t?.evidence),
      ticket: newer(was.ticket, t?.ticket),
      report: newer(was.report, t?.report),
      cases: newer(was.cases, t?.cases),
      bugs: mergeBugs(was.bugs, t?.bugs, was.promptAt),
    };
    this.hints.set(id, hint);
    return hint;
  }

  // The session you typed into last, and its evidence folder. Newest first:
  // the folder its tools touched, or a ticket you typed; then the ticket in
  // the name you gave the session, then the one in its title. A ticket with
  // no evidence folder is passed over, not a dead end.
  activeEvidence(sessions, now) {
    let active = null;
    for (const s of sessions) if (s.promptAt && (!active || s.promptAt > active.promptAt)) active = s;
    if (!active) return null;
    const hint = this.hints.get(active.id) ?? {};
    const candidates = [
      hint.evidence && { folder: hint.evidence.folder, at: hint.evidence.at },
      hint.ticket && { ticket: hint.ticket.key, at: hint.ticket.at },
      lastTicket(active.name) && { ticket: lastTicket(active.name), at: 0 },
      lastTicket(active.title) && { ticket: lastTicket(active.title), at: -1 },
    ]
      .filter(Boolean)
      .sort((a, b) => b.at - a.at);
    let folder = null;
    for (const c of candidates) {
      const where = c.folder ?? findTicketFolder(active.cwd, c.ticket, this.evidenceIndex, now);
      folder = where ? describeFolder(where, active.cwd) : null;
      if (folder) break;
    }
    // The bug report: the one the session named last, else the newest beside
    // the evidence folder.
    const caseFolder = folder ? path.dirname(folder.folder) : null;
    const reportFile = resolveReport(hint.report?.file, caseFolder) ?? (caseFolder ? newestReport(caseFolder) : null);
    // Every bug report of the session's latest output, for the Bug report key
    // to open together (BugTurn).
    const reports = resolveBugSet(hint.bugs, caseFolder)
      .map((f) => describeReport(f, active.cwd))
      .filter(Boolean);
    // Test cases written since the last bug report was named put the Bug
    // report and Copy for Jira keys in test case mode.
    const cases = hint.cases ? describeCases(hint.cases.folder, active.cwd) : null;
    const mode = cases && (!hint.report || hint.cases.at > hint.report.at) ? 'cases' : 'report';
    return {
      agent: active.agent,
      sessionId: active.id,
      project: active.project,
      // What the keys call the session when it has no folder: your name for it first.
      name: active.name || active.title,
      promptAt: active.promptAt,
      ...(folder ?? { folder: null }),
      report: reportFile ? describeReport(reportFile, active.cwd) : null,
      reports,
      cases,
      mode,
    };
  }

  // Parse a file only when it changed.
  cached(file, parse) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      return null;
    }
    const hit = this.parsed.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value;
    const value = parse(file, st);
    this.parsed.set(file, { mtimeMs: st.mtimeMs, size: st.size, value });
    return value;
  }

  claudeSessions() {
    const dir = path.join(this.claudeDir, 'sessions');
    let names = [];
    try {
      // Only <pid>.json: the <pid>.<hash>.key files next to them are secrets.
      names = fs.readdirSync(dir).filter((n) => /^\d+\.json$/.test(n));
    } catch {
      return [];
    }
    const out = [];
    for (const name of names) {
      let reg;
      try {
        reg = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      } catch {
        continue;
      }
      if (typeof reg.sessionId !== 'string' || !isAlive(reg.pid)) continue; // left behind by a crash
      const file = this.claudeTranscript(reg.sessionId, reg.cwd);
      const t = file ? this.cached(file, (f) => parseClaudeTranscript(readTail(f), reg.cwd)) : null;
      const hint = this.rememberAll(reg.sessionId, t, file, (f) => parseClaudeTranscript(historyLines(readTail(f, HISTORY_BYTES)), reg.cwd));
      out.push({
        agent: 'claude',
        id: reg.sessionId,
        cwd: typeof reg.cwd === 'string' ? reg.cwd : '',
        project: projectName(reg.cwd),
        title: t?.title || (typeof reg.name === 'string' ? reg.name : ''),
        // The name you gave it (/rename), which the title doesn't show.
        name: typeof reg.name === 'string' ? reg.name : '',
        kind: typeof reg.kind === 'string' ? reg.kind : null,
        status: claudeStatus(reg.status, t),
        waitingFor: reg.status === 'waiting' && typeof reg.waitingFor === 'string' ? reg.waitingFor : null,
        statusSince: num(reg.statusUpdatedAt) ?? num(reg.updatedAt),
        lastActivityAt: t?.lastAt ?? num(reg.updatedAt) ?? num(reg.startedAt),
        promptAt: hint.promptAt,
        recent: t?.recent ?? [],
        file,
      });
    }
    return out;
  }

  // ~/.claude/projects/<cwd with every non-alphanumeric as "-">/<sessionId>.jsonl,
  // or wherever that session id turns up.
  claudeTranscript(sessionId, cwd) {
    const known = this.transcripts.get(sessionId);
    if (known && fs.existsSync(known)) return known;
    const projects = path.join(this.claudeDir, 'projects');
    const guess = typeof cwd === 'string' ? path.join(projects, cwd.replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}.jsonl`) : null;
    let found = guess && fs.existsSync(guess) ? guess : null;
    if (!found) {
      try {
        for (const d of fs.readdirSync(projects)) {
          const f = path.join(projects, d, `${sessionId}.jsonl`);
          if (fs.existsSync(f)) {
            found = f;
            break;
          }
        }
      } catch {}
    }
    if (found) this.transcripts.set(sessionId, found);
    return found;
  }

  codexSessions(now) {
    const files = (this.codexUsage?.recentFiles ?? []).filter((f) => now - f.mtimeMs < CODEX_OPEN_MS);
    const out = [];
    for (const f of files) {
      const r = this.cached(f.file, (file) => parseCodexRollout(readHead(file), readTail(file)));
      if (!r?.id) continue;
      const hint = this.rememberAll(r.id, r, f.file, (file) => parseCodexRollout(readHead(file), historyLines(readTail(file, HISTORY_BYTES))));
      let status = r.status;
      if (status === 'working' && now - f.mtimeMs > CODEX_QUIET_MS) status = 'quiet';
      out.push({
        agent: 'codex',
        id: r.id,
        cwd: r.cwd,
        project: projectName(r.cwd),
        title: '',
        kind: r.originator,
        status,
        waitingFor: null,
        statusSince: r.statusAt,
        lastActivityAt: r.lastAt ?? f.mtimeMs,
        promptAt: hint.promptAt,
        recent: r.recent,
        file: f.file,
      });
    }
    return out;
  }
}

function claudeStatus(registryStatus, t) {
  if (registryStatus === 'busy') return 'working';
  if (registryStatus === 'waiting') return 'needs-you';
  if (registryStatus === 'idle' || registryStatus === 'shell') return t?.interrupted ? 'interrupted' : 'your-turn';
  return t?.interrupted ? 'interrupted' : 'your-turn';
}

// ---- Claude Code transcript ----

// Wrappers Claude Code puts around things that aren't your words.
const CLAUDE_NOISE = /^<(local-command-|system-reminder|bash-|user-memory-input|command-message)/;
// Tools that write files: what they touch is the session's output.
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

function parseClaudeTranscript(text, cwd) {
  let title = '';
  let lastAt = null;
  let interrupted = false;
  let promptAt = null; // when you last typed here
  let evidence = null; // { folder, at }: the evidence folder last named
  let ticket = null; // { key, at }: the ticket you last typed
  let report = null; // { file, at }: the bug report you, its tools or its replies named last
  const noteReport = (value, at) => {
    const file = reportFiles(value, cwd).at(-1);
    if (file && Number.isFinite(at)) report = { file, at };
  };
  let cases = null; // { folder, at }: the case folder whose test cases were last written or named
  const noteCases = (value, at) => {
    const folder = caseFolders(value, cwd).at(-1);
    if (folder && Number.isFinite(at)) cases = { folder, at };
  };
  const bugs = new BugTurn();
  const items = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue; // cut by the tail window, or still being written
    }
    const at = Date.parse(e.timestamp);
    if (Number.isFinite(at)) lastAt = at;
    if (e.type === 'ai-title' && typeof e.aiTitle === 'string') title = e.aiTitle;
    if (e.isSidechain || e.isMeta || !e.message) continue;
    const content = e.message.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    if (e.type === 'user') {
      if (blocks.some((b) => b?.type === 'tool_result')) continue;
      const said = blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n').trim();
      if (!said) continue;
      if (said.startsWith('[Request interrupted')) {
        interrupted = true;
        items.push({ kind: 'note', text: 'interrupted', at });
        continue;
      }
      const command = /^<command-name>([^<]*)<\/command-name>/.exec(said);
      if (command) {
        const args = /<command-args>([^<]*)<\/command-args>/.exec(said);
        items.push({ kind: 'you', text: `${command[1]} ${args ? args[1] : ''}`.trim(), at });
      } else if (!CLAUDE_NOISE.test(said)) items.push({ kind: 'you', text: said, at });
      interrupted = false;
      // Claude Code marks what you typed as human. Older transcripts carry no
      // origin; there a background task's report isn't yours either.
      const typed = e.origin ? e.origin.kind === 'human' : (command || !CLAUDE_NOISE.test(said)) && !said.startsWith('<task-notification');
      if (typed && Number.isFinite(at)) {
        promptAt = at;
        bugs.prompt(at);
        const key = ticketsIn(said).at(-1);
        if (key) ticket = { key, at };
        const folder = evidenceFolders(said, cwd).at(-1);
        if (folder) evidence = { folder, at };
        noteReport(said, at);
        noteCases(said, at);
      }
    } else if (e.type === 'assistant') {
      for (const b of blocks) {
        if (b?.type === 'text' && b.text?.trim()) {
          items.push({ kind: 'agent', text: b.text.trim(), at });
          noteReport(b.text, at); // "Report: shop/test-cases/.../BUG-x.md"
          noteCases(b.text, at);
          bugs.note('named', reportFiles(b.text, cwd), at);
        } else if (b?.type === 'tool_use') {
          items.push({ kind: 'tool', text: toolLine(b.name, b.input, cwd), at });
          noteReport(b.input, at);
          // Only files it wrote are the session's test cases or bug reports. A
          // /func run reading them, or a shell command reading another story's
          // as a template, is not.
          if (WRITE_TOOLS.has(b.name)) {
            noteCases(b.input, at);
            bugs.note('wrote', reportFiles(b.input, cwd), at);
          }
          const folder = evidenceFolders(b.input, cwd).at(-1);
          if (folder && Number.isFinite(at)) evidence = { folder, at };
        }
      }
      interrupted = false;
    }
  }
  return { title, lastAt, interrupted, promptAt, evidence, ticket, report, cases, bugs: bugs.result(), recent: items.slice(-RECENT_ITEMS).map(clipItem) };
}

// The bug reports of a session's latest output: those of the last turn (from
// one prompt of yours to the next) in which its tools wrote a BUG-*.md or its
// replies named one. A report written in an earlier turn still counts when the
// last reply names it: that reply is the summary of what the output holds.
// The newest naming reply's order comes first, then what the turn named
// before it, then what it wrote. Refs as reportFiles gives them: absolute
// paths, or bare names for resolveBugSet to settle.
class BugTurn {
  constructor() {
    this.turnAt = null; // the prompt the current turn started with; null before the first one seen
    this.set = null;
  }

  prompt(at) {
    this.turnAt = at;
  }

  note(kind, refs, at) {
    if (!refs.length || !Number.isFinite(at)) return;
    if (!this.set || this.set.turnAt !== this.turnAt) this.set = { turnAt: this.turnAt, lastNamed: [], named: [], wrote: [], at };
    const s = this.set;
    if (kind === 'named') s.lastNamed = refs;
    for (const r of refs) if (!s[kind].includes(r)) s[kind].push(r);
    s.at = at;
  }

  result() {
    if (!this.set) return null;
    const { turnAt, at, lastNamed, named, wrote } = this.set;
    return { turnAt, at, refs: [...new Set([...lastNamed, ...named, ...wrote])] };
  }
}

// One turn seen by two reads (the whole transcript, then its tail) is one set;
// a later turn's replaces an earlier one's. A tail that starts inside a turn
// never sees its prompt (turnAt null): that turn began at the last prompt known.
function mergeBugs(was, t, promptAt) {
  if (!t) return was ?? null;
  const now = { ...t, turnAt: t.turnAt ?? promptAt ?? null };
  if (!was) return now;
  if (now.turnAt === was.turnAt) return { turnAt: now.turnAt, at: Math.max(was.at, now.at), refs: [...new Set([...now.refs, ...was.refs])] };
  return (now.turnAt ?? -Infinity) > (was.turnAt ?? -Infinity) ? now : was;
}

// A bug set as files that exist, each once: a bare name settles in the folder
// of a path the same set names, else beside the evidence folder.
function resolveBugSet(set, caseFolder) {
  if (!set) return [];
  const dirs = [...new Set(set.refs.filter((r) => path.isAbsolute(r)).map((r) => path.dirname(r)))];
  const seen = new Set();
  const out = [];
  for (const ref of set.refs) {
    let file = null;
    for (const dir of path.isAbsolute(ref) ? [null] : [...dirs, caseFolder].filter(Boolean)) {
      file = resolveReport(ref, dir);
      if (file) break;
    }
    const key = file && (process.platform === 'win32' ? file.toLowerCase() : file);
    if (file && !seen.has(key)) seen.add(key), out.push(file);
  }
  return out;
}

// "Bash npm test", "Edit src/cart.js", "Read README.md": the tool and its target.
function toolLine(name, input, cwd) {
  const d = describeRequest({ tool_name: name, tool_input: input, cwd });
  // Whole command on one line (clipItem folds the whitespace); a first line
  // like "node -e '" says nothing.
  if (name === 'Bash' || name === 'PowerShell') return `${name} ${d.detail}`.trim();
  if (name === 'WebFetch' || name === 'WebSearch') return `${name} ${firstLine(d.detail)}`.trim();
  if ((name === 'Task' || name === 'Agent') && typeof input?.description === 'string') return `${name} ${input.description}`;
  return d.title;
}

// ---- Codex rollout ----

function parseCodexRollout(head, tail) {
  let meta = null;
  try {
    const nl = head.indexOf('\n');
    const first = JSON.parse(nl === -1 ? head : head.slice(0, nl));
    if (first.type === 'session_meta') meta = first.payload;
  } catch {}
  let cwd = typeof meta?.cwd === 'string' ? meta.cwd : '';
  let status = 'your-turn';
  let statusAt = null;
  let lastAt = null;
  let promptAt = null;
  let evidence = null;
  let ticket = null;
  let report = null;
  let cases = null;
  const bugs = new BugTurn();
  const items = [];
  for (const line of tail.split('\n')) {
    if (!line) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const at = Date.parse(o.timestamp);
    if (Number.isFinite(at)) lastAt = at;
    const p = o.payload || {};
    if (o.type === 'turn_context' && typeof p.cwd === 'string') cwd = p.cwd;
    if (o.type !== 'event_msg') continue;
    if (p.type === 'task_started') [status, statusAt] = ['working', at];
    else if (p.type === 'task_complete') [status, statusAt] = ['your-turn', at];
    else if (p.type === 'turn_aborted') {
      [status, statusAt] = ['interrupted', at];
      items.push({ kind: 'note', text: p.reason || 'interrupted', at });
    } else if (p.type === 'item_completed' && p.item) {
      const item = codexItem(p.item);
      if (item) items.push({ ...item, at });
      if (!Number.isFinite(at)) continue;
      if (item?.kind === 'you') {
        promptAt = at;
        bugs.prompt(at);
        const key = ticketsIn(item.text).at(-1);
        if (key) ticket = { key, at };
      }
      const touched = codexTouched(p.item);
      const folder = evidenceFolders(touched, cwd).at(-1);
      if (folder) evidence = { folder, at };
      // Its replies count for the report, as Claude's do: they name the file they wrote.
      const reply = p.item.type === 'AgentMessage' && Array.isArray(p.item.content) ? p.item.content.map((c) => c?.text || '') : [];
      const file = reportFiles([...touched, ...reply], cwd).at(-1);
      if (file) report = { file, at };
      if (p.item.type === 'FileChange') bugs.note('wrote', reportFiles(touched, cwd), at);
      bugs.note('named', reportFiles(reply, cwd), at);
      // A command may only read the cases; a file change or a message is output.
      const caseFolder = caseFolders([...(p.item.type === 'CommandExecution' ? [] : touched), ...reply], cwd).at(-1);
      if (caseFolder) cases = { folder: caseFolder, at };
    }
  }
  const id = typeof meta?.session_id === 'string' ? meta.session_id : typeof meta?.id === 'string' ? meta.id : null;
  return {
    id,
    cwd,
    originator: typeof meta?.originator === 'string' ? meta.originator : null,
    status,
    statusAt,
    lastAt,
    promptAt,
    evidence,
    ticket,
    report,
    cases,
    bugs: bugs.result(),
    recent: items.slice(-RECENT_ITEMS).map(clipItem),
  };
}

// What a Codex item names: your message, the command it ran, the files it changed.
function codexTouched(item) {
  switch (item.type) {
    case 'UserMessage':
      return Array.isArray(item.content) ? item.content.map((c) => c?.text || '') : [];
    case 'CommandExecution':
      return [item.command, item.parsed_cmd?.map((c) => c?.cmd)].flat(2).filter((s) => typeof s === 'string');
    case 'FileChange':
      return Object.keys(item.changes || {});
    default:
      return [];
  }
}

function codexItem(item) {
  const text = (content) => (Array.isArray(content) ? content.map((c) => c?.text || '').join('\n').trim() : '');
  switch (item.type) {
    case 'UserMessage':
      return { kind: 'you', text: text(item.content) };
    case 'AgentMessage':
      // :codex-file-citation{path="D:/x/HANDOVER.md" ...} reads better as the file name.
      return {
        kind: 'agent',
        text: text(item.content).replace(/:codex-file-citation\{[^}]*?path="([^"]*)"[^}]*\}/g, (_, p) => p.split(/[\\/]/).pop()),
      };
    case 'CommandExecution': {
      const cmd = item.parsed_cmd?.[0]?.cmd || (Array.isArray(item.command) ? item.command[item.command.length - 1] : item.command);
      return { kind: 'tool', text: `Run ${String(cmd || '')}${item.status === 'failed' ? '  (failed)' : ''}` };
    }
    case 'FileChange': {
      const files = Object.keys(item.changes || {}).map((f) => f.split(/[\\/]/).pop());
      return { kind: 'tool', text: `Edit ${files.slice(0, 3).join(', ')}${files.length > 3 ? ` +${files.length - 3}` : ''}` };
    }
    default:
      return null;
  }
}

// ---- helpers ----

// One line each; agent text loses its markdown emphasis on the way.
function clipItem(item) {
  let t = item.text;
  if (item.kind === 'agent') t = t.replace(/\*\*|__|`/g, '').replace(/^#{1,6}\s+/gm, '');
  t = t.replace(/\s+/g, ' ').trim();
  return { ...item, text: t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}…` : t, at: Number.isFinite(item.at) ? item.at : null };
}

function firstLine(s) {
  return String(s).split('\n')[0].trim();
}

// "Checkout flow rework v2 PROJ-480" -> PROJ-480
function lastTicket(name) {
  return ticketsIn(name).at(-1) ?? null;
}

// The lines of a whole transcript the Evidence and Bug report keys need: what
// you typed (Claude Code marks it human; Codex calls it a UserMessage) and
// anything naming an evidence folder or a BUG-*.md. Only these get parsed, so
// a 30 MB file costs a string search, not 30 MB of JSON.
function historyLines(text) {
  return text
    .split('\n')
    .filter((line) => line.includes('BUG-') || /evidence|TC\d+_|XRAY-IMPORT|xray-steps-import|Create-Jira-Tests|"origin":\{"kind":"human"|"UserMessage"/i.test(line))
    .join('\n');
}

function num(v) {
  return Number.isFinite(v) ? v : null;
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

function readTail(file, bytes = TAIL_BYTES) {
  return readRange(file, (size) => Math.max(0, size - bytes), bytes);
}

// The first line of a rollout (session_meta) holds the base instructions and
// can be tens of KB.
function readHead(file, bytes = 256 * 1024) {
  return readRange(file, () => 0, bytes);
}

function readRange(file, startOf, bytes) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = startOf(size);
    const buf = Buffer.alloc(Math.min(bytes, size - start));
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text; // drop the cut first line
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

module.exports = { SessionsSource, parseClaudeTranscript, parseCodexRollout, toolLine };
