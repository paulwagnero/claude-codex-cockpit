'use strict';
// Panel renderer. State arrives over SSE; ages, countdowns and pace are
// recomputed every second. DOM nodes are keyed and reused, so an approval's
// arming delay, an open window row and the scroll position survive updates.

const U = window.CockpitUsage;
const bridge = window.cockpit; // only inside the Electron window
const TOKEN = document.querySelector('meta[name="cockpit-token"]').content;
const STALE_MS = 5 * 60 * 1000;
// Buttons that just appeared under the pointer can't be hit by accident.
const ARM_MS = 700;
// "Tell every window" asks twice: the second press has to come this soon.
const CONFIRM_MS = 6000;
const TICKS_KEY = 'cockpit.ticked';
const TICK_TTL_MS = 7 * 24 * 3600 * 1000;

const $ = (id) => document.getElementById(id);
const fromTemplate = (id) => $(id).content.firstElementChild.cloneNode(true);
const setText = (el, text) => {
  if (el.textContent !== text) el.textContent = text;
};

const ICONS = {
  clock: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="6"/><path d="M8 4.8V8l2.2 1.4"/></svg>',
  warning: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.2l6 10.6H2z"/><path d="M8 6.5v2.8M8 11.1v.1"/></svg>',
  link: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2.2-2.2a2.6 2.6 0 0 0-3.7-3.7l-.9.9"/><path d="M9.2 6.8a2.6 2.6 0 0 0-3.7 0L3.3 9a2.6 2.6 0 0 0 3.7 3.7l.9-.9"/></svg>',
  lock: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 015 0v2"/></svg>',
  done: '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 7.3l3 3 6-6.6"/></svg>',
};

const STATUS_WORDS = {
  approval: 'waiting for your answer',
  'needs-you': 'waiting for you',
  working: 'working',
  interrupted: 'interrupted',
  'your-turn': 'finished its turn',
  quiet: 'quiet',
};

let state = null;
let attention = false;
const approvalViews = new Map(); // approval id -> { el, armedAt }
const windowViews = new Map(); // "agent:id" -> <details>
const reminderViews = new Map(); // reminder id -> row
const ticked = loadTicks();

for (const el of document.querySelectorAll('.meter')) el.append($('meter').content.cloneNode(true));

// ---- small helpers ----

function ago(ms) {
  const m = Math.floor(Math.max(0, ms) / 60000);
  if (m < 1) return 'now';
  if (m < 60) return `${m} m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h` : `${Math.floor(h / 24)} d`;
}

function hhmm(at) {
  return new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

// Insert el at position i without moving nodes that are already in place:
// moving a node under the pointer would swallow a click.
function place(box, el, i) {
  if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null);
}

// "[API] PROJ-584: Checkout page rework" -> title "[API] Checkout page rework", key "PROJ-584".
const KEY_RE = /\b[A-Z][A-Z0-9]{1,9}-\d{1,6}\b/;
function splitTitle(s) {
  const raw = String(s?.title || s?.name || s?.project || 'Untitled').trim();
  const m = KEY_RE.exec(raw);
  if (!m) return { title: raw, key: '' };
  const rest = raw.replace(new RegExp(`${m[0]}\\s*[:-]?\\s*`), '').replace(/\s{2,}/g, ' ').trim();
  return { title: rest || raw, key: m[0] };
}

function allSessions() {
  return (state?.projects || []).flatMap((p) => p.sessions);
}

function sessionByKey(key) {
  return allSessions().find((s) => `${s.agent}:${s.id}` === key) || null;
}

function modelName(m) {
  const known = { haiku: 'Claude Haiku', sonnet: 'Claude Sonnet', opus: 'Claude Opus' };
  return known[m] || m;
}

// ---- usage ----

function hasUsage(u) {
  return Boolean(u && (u.fiveHour || u.weekly));
}

function renderMeter(el, w, now, label) {
  const d = U.describeWindow(w, now);
  const level = d ? d.level : 'none';
  el.dataset.level = level;
  setText(el.querySelector('.mlabel'), label);
  el.querySelector('.fill').style.width = `${d ? d.usedPercent : 0}%`;
  el.querySelector('.elapsed').style.left = `${d ? d.elapsedPct : 0}%`;
  setText(el.querySelector('.pct'), !d ? '-' : U.formatPercent(d.usedPercent));
  setText(el.querySelector('.reset'), !d ? 'no data yet' : level === 'reset' ? 'reset' : `resets in ${U.formatDuration(d.remainingSec)}`);
  // The recent pace warns about a burst even while the bar is still green; the
  // whole-window average only speaks up once the bar is warn or hot.
  const recent = d?.paceBasis === 'recent';
  const pace = d && d.exhaustsInSec != null && (recent || level === 'warn' || level === 'hot');
  setText(el.querySelector('.note'), pace ? `out in ${U.formatDuration(d.exhaustsInSec)}` : '');
  el.title = !d
    ? 'no data yet'
    : level === 'reset'
      ? 'window reset; new numbers arrive with the next response'
      : `${U.formatPercent(d.usedPercent)} used, ${Math.round(d.elapsedPct)}% of the window gone\n` +
        `resets ${new Date(d.resetsAt * 1000).toLocaleString()} (in ${U.formatDuration(d.remainingSec)})\n` +
        `projection: ${recent ? 'your burn over the last 30 minutes' : 'average since the window started'}`;
}

function renderUsage(now) {
  const codexOn = hasUsage(state.usage?.codex);
  for (const box of document.querySelectorAll('.usage')) {
    const provider = box.dataset.provider;
    box.hidden = provider === 'codex' && !codexOn;
    if (box.hidden) continue;
    const u = state.usage?.[provider];
    for (const el of box.querySelectorAll('.meter')) {
      const five = el.dataset.window === 'fiveHour';
      const label = codexOn ? `${provider === 'claude' ? 'Claude' : 'Codex'} ${five ? '5 h' : 'week'}` : five ? '5 hours' : 'This week';
      renderMeter(el, u?.[el.dataset.window], now, label);
    }
  }
  const c = state.usage?.claude;
  setText($('usage-meta'), c?.updatedAt && now - c.updatedAt > STALE_MS ? `as of ${ago(now - c.updatedAt)} ago` : '');
}

// ---- windows ----

// The live status wins where it is certain (working, waiting on you); the
// digest says the rest (parked, done).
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

function lineOf(s, ai) {
  if (s.status === 'approval') return 'Waiting for your answer above';
  if (ai?.line) return ai.line;
  if (s.waitingFor) return s.waitingFor;
  const recent = s.recent || [];
  const last = [...recent].reverse().find((r) => r.kind === 'agent') || recent[recent.length - 1];
  if (last) return last.text;
  // A window just opened has done nothing yet: say what it is doing.
  const word = STATUS_WORDS[s.status];
  return word ? word[0].toUpperCase() + word.slice(1) : '';
}

function renderWindows(now) {
  const lines = state.orchestrator?.digest?.lines || {};
  const items = allSessions()
    .map((s) => {
      const key = `${s.agent}:${s.id}`;
      const ai = lines[key];
      const look = lookOf(s, ai);
      return { s, key, ai, look, rank: rankOf(s, look) };
    })
    .sort((a, b) => a.rank - b.rank || (b.s.lastActivityAt ?? 0) - (a.s.lastActivityAt ?? 0));
  const keep = new Set(items.map((it) => it.key));
  for (const [key, el] of windowViews) {
    if (!keep.has(key)) {
      el.remove();
      windowViews.delete(key);
    }
  }
  const box = $('windows');
  items.forEach((it, i) => {
    let el = windowViews.get(it.key);
    if (!el) {
      el = fromTemplate('window');
      el.dataset.key = it.key;
      windowViews.set(it.key, el);
    }
    place(box, el, i);
    renderWindow(el, it, now);
  });
  $('no-sessions').hidden = items.length > 0;
}

function renderWindow(el, { s, ai, look }, now) {
  el.dataset.look = look;
  const st = el.querySelector('.st');
  if (st.dataset.look !== look) {
    st.dataset.look = look;
    st.innerHTML = look === 'done' ? ICONS.done : '<i></i>';
  }
  const { title, key } = splitTitle(s);
  setText(el.querySelector('.head .t'), title);
  setText(el.querySelector('.key'), key);
  const since = s.statusSince ?? s.lastActivityAt;
  setText(el.querySelector('.head .age'), since ? ago(now - since) : '');
  setText(el.querySelector('.win .s'), lineOf(s, ai));
  el.querySelector('summary').title = `${s.title || s.project || ''}\n${s.waitingFor || STATUS_WORDS[s.status] || s.status}`;
  const recentKey = JSON.stringify(s.recent);
  if (el.dataset.recent !== recentKey) {
    el.dataset.recent = recentKey;
    el.querySelector('.recent').replaceChildren(
      ...(s.recent || []).map((r) => {
        const li = document.createElement('li');
        li.dataset.kind = r.kind;
        li.textContent = r.text;
        li.title = r.text;
        return li;
      }),
    );
  }
  setText(el.querySelector('.where'), `${s.agent === 'codex' ? 'Codex' : 'Claude Code'} · ${s.cwd || s.project || ''}`);
}

function reveal(key) {
  const el = key && windowViews.get(key);
  if (!el) return;
  el.open = true;
  el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

// ---- needs you: what the digest says only you can do ----

function loadTicks() {
  try {
    const now = Date.now();
    const saved = JSON.parse(localStorage.getItem(TICKS_KEY) || '{}');
    return new Map(Object.entries(saved).filter(([, at]) => now - at < TICK_TTL_MS));
  } catch {
    return new Map();
  }
}

function saveTicks() {
  try {
    localStorage.setItem(TICKS_KEY, JSON.stringify(Object.fromEntries(ticked)));
  } catch {}
}

const reminderId = (n) => `${n.session || ''}|${n.title}`.toLowerCase();

function buildReminder(id) {
  const el = fromTemplate('reminder');
  el.querySelector('.tick').addEventListener('click', () => {
    if (ticked.has(id)) ticked.delete(id);
    else ticked.set(id, Date.now());
    saveTicks();
    render();
  });
  el.querySelector('.body').addEventListener('click', () => reveal(el.dataset.session));
  return el;
}

// Returns how many are not ticked off yet.
function renderNeeds() {
  const list = state.orchestrator?.digest?.needsYou || [];
  const keep = new Set(list.map(reminderId));
  for (const [id, el] of reminderViews) {
    if (!keep.has(id)) {
      el.remove();
      reminderViews.delete(id);
    }
  }
  const box = $('needs');
  list.forEach((n, i) => {
    const id = reminderId(n);
    let el = reminderViews.get(id);
    if (!el) {
      el = buildReminder(id);
      reminderViews.set(id, el);
    }
    place(box, el, i);
    const s = n.session && sessionByKey(n.session);
    const where = s ? splitTitle(s).key || splitTitle(s).title : '';
    const detail = n.detail || '';
    setText(el.querySelector('.t'), n.title);
    setText(el.querySelector('.s'), where && !detail.includes(where) ? [detail, where].filter(Boolean).join(' · ') : detail);
    el.dataset.session = n.session || '';
    el.classList.toggle('done', ticked.has(id));
  });
  return list.filter((n) => !ticked.has(reminderId(n))).length;
}

// ---- put together ----

function renderNoticed() {
  const list = state.orchestrator?.digest?.noticed || [];
  const box = $('noticed');
  const key = JSON.stringify(list);
  if (box.dataset.key !== key) {
    box.dataset.key = key;
    box.replaceChildren(
      ...list.map((n) => {
        const el = fromTemplate('notice');
        el.dataset.kind = n.kind;
        el.querySelector('.ico').innerHTML = ICONS[n.kind] || ICONS.link;
        el.querySelector('.body').textContent = n.text;
        return el;
      }),
    );
  }
  $('noticed-sec').hidden = list.length === 0;
}

// ---- headline ----

function renderHead(now, approvalCount, openReminders) {
  const o = state.orchestrator;
  const d = o?.digest;
  const n = approvalCount + openReminders;
  const count = n === 0 ? 'Nothing needs you' : n === 1 ? '1 thing needs you' : `${n} things need you`;
  let headline = count;
  let lede = '';
  if (!o?.enabled) {
    headline = approvalCount ? count : 'No requests waiting';
    lede = 'The orchestrator is off, so only permission requests show here.';
  } else if (d) {
    lede = d.summary;
  } else if (o.status === 'error') {
    headline = approvalCount ? count : 'No summary yet';
    lede = `Couldn't read your windows: ${o.error}`;
  } else if (allSessions().length === 0) {
    lede = 'No open windows.';
  } else {
    headline = approvalCount ? count : 'Reading your windows';
    lede = 'The first summary takes about half a minute.';
  }
  setText($('headline'), headline);
  setText($('lede'), lede);

  const date = new Date(now).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short' });
  const failed = o?.status === 'error' && d ? ' · last update failed' : '';
  setText($('when'), `${date}${d ? ` · updated ${hhmm(d.at)}` : ''}${failed}`);
  $('when').title = o?.status === 'error' ? o.error || '' : '';
  $('thinking').hidden = o?.status !== 'thinking';
  $('refresh').hidden = !o?.enabled;
  $('refresh').disabled = o?.status === 'thinking';
  $('ask').hidden = !o?.enabled;
  setText($('foot'), o?.enabled ? `${modelName(o.model)} reads your windows. It never approves or sends anything on its own.` : '');
}

// ---- approvals ----

function seconds(sec) {
  return sec < 120 ? `${Math.ceil(sec)}s` : U.formatDuration(sec);
}

function buildApproval(a) {
  const el = fromTemplate('approval');
  const s = a.sessionId && allSessions().find((x) => x.id === a.sessionId);
  const where = s ? splitTitle(s).title : a.project || a.cwd || 'unknown folder';
  el.querySelector('.who').textContent = `${a.agent === 'codex' ? 'Codex' : 'Claude Code'} · ${where}`;
  el.querySelector('.who').title = a.cwd || '';
  el.querySelector('.what').textContent = a.title;
  const detail = el.querySelector('.detail');
  detail.textContent = a.detail;
  detail.hidden = !a.detail;
  el.querySelector('.why').textContent = a.note || '';
  // Only when the request can be remembered: Claude Code's own suggestion, or
  // a Codex command kept by the cockpit.
  const always = el.querySelector('.always');
  always.hidden = !a.always;
  if (a.always) always.title = `Approve, and remember it: ${a.always.what} (${a.always.where})`;
  for (const btn of el.querySelectorAll('button[data-decision]')) {
    btn.addEventListener('click', () => answer(a.id, btn.dataset.decision, el));
  }
  return el;
}

function updateApproval(view, a, now) {
  const sent = view.el.classList.contains('sent');
  if (!sent) for (const btn of view.el.querySelectorAll('button[data-decision]')) btn.disabled = now < view.armedAt;
  setText(view.el.querySelector('.age'), `${seconds(Math.max(0, (now - a.createdAt) / 1000))} ago`);
  const left = seconds(Math.max(0, (a.expiresAt - now) / 1000));
  if (!sent) {
    setText(
      view.el.querySelector('.fallback'),
      a.fallback === 'after' ? `Goes to the terminal prompt in ${left}` : a.fallback === 'deny' ? `Headless run: denied in ${left}` : 'Also waiting in the terminal',
    );
  }
}

function renderApprovals(list, now) {
  const ids = new Set(list.map((a) => a.id));
  for (const [id, view] of approvalViews) {
    if (!ids.has(id)) {
      view.el.remove();
      approvalViews.delete(id);
    }
  }
  const home = $('approvals');
  for (const a of list) {
    let view = approvalViews.get(a.id);
    const fresh = !view;
    if (fresh) {
      view = { el: buildApproval(a), armedAt: now + ARM_MS };
      approvalViews.set(a.id, view);
      setTimeout(render, ARM_MS + 20);
    }
    if (view.el.parentElement !== home) home.append(view.el);
    if (fresh) view.el.scrollIntoView({ block: 'nearest' });
    updateApproval(view, a, now);
  }
  setAttention(list.length > 0);
}

async function answer(id, decision, el) {
  el.classList.add('sent');
  for (const btn of el.querySelectorAll('button')) btn.disabled = true;
  const fallback = el.querySelector('.fallback');
  fallback.textContent = decision === 'allow' || decision === 'always' ? 'Approving' : decision === 'deny' ? 'Denying' : 'Handing back to the terminal';
  try {
    const res = await post(`/api/approvals/${id}`, { decision });
    if (!res.ok) fallback.textContent = 'Already answered';
  } catch {
    // Server unreachable: the hook falls back on its own. Let the user retry.
    el.classList.remove('sent');
    fallback.textContent = 'Server unreachable';
  }
}

function setAttention(on) {
  if (on === attention) return;
  attention = on;
  document.body.classList.toggle('attention', on);
  bridge?.attention(on);
}

function post(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Cockpit-Token': TOKEN },
    body: JSON.stringify(body),
  });
}

// ---- tell every window ----

let confirmUntil = 0;

function showSent(text, kind = '') {
  const el = $('sent');
  el.textContent = text;
  el.dataset.kind = kind;
}

function relayResult(sentTo = [], failed = []) {
  const n = sentTo.length;
  const head = n === 0 ? 'No window got it' : `Sent to ${n} window${n === 1 ? '' : 's'}`;
  return failed.length ? `${head}, not to ${failed.join(', ')}` : head;
}

$('ask').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('ask-text');
  const text = input.value.trim();
  if (!text) return;
  const now = Date.now();
  if (now > confirmUntil) {
    confirmUntil = now + CONFIRM_MS;
    $('ask').classList.add('confirm');
    showSent('Press send again to tell every open Claude Code window.', 'confirm');
    setTimeout(() => {
      if (confirmUntil && Date.now() >= confirmUntil) {
        confirmUntil = 0;
        $('ask').classList.remove('confirm');
        if ($('sent').dataset.kind === 'confirm') showSent('');
      }
    }, CONFIRM_MS + 50);
    return;
  }
  confirmUntil = 0;
  $('ask').classList.remove('confirm');
  input.disabled = $('ask-send').disabled = true;
  showSent('Sending to every window');
  try {
    const res = await post('/api/orchestrator/relay', { text });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `failed (${res.status})`);
    input.value = '';
    showSent(relayResult(body.sentTo, body.failed));
  } catch (err) {
    showSent(`Couldn't send: ${err.message}`, 'error');
  } finally {
    input.disabled = $('ask-send').disabled = false;
  }
});
$('ask-text').addEventListener('input', () => {
  if (!confirmUntil) return;
  confirmUntil = 0;
  $('ask').classList.remove('confirm');
  showSent('');
});

$('refresh').addEventListener('click', async () => {
  $('refresh').disabled = true;
  try {
    await post('/api/orchestrator/refresh', {});
  } catch {}
});

// ---- connections (Electron only: settings edits run in the main process) ----

const PART_LABELS = {
  'claude-usage': 'Claude Code · usage bars',
  'claude-approvals': 'Claude Code · approvals',
  'codex-approvals': 'Codex · approvals',
  streamdeck: 'Stream Deck · keys',
};
const PART_STATE = {
  on: { text: 'connected', button: 'Disconnect', action: 'disconnect' },
  off: { text: 'not connected', button: 'Connect', action: 'connect' },
  outdated: { text: 'needs update', button: 'Update', action: 'connect' },
  unavailable: { text: 'not installed' },
  error: { text: "can't read settings" },
};

function renderSetup(s) {
  const rows = document.querySelector('#setup .setup-rows');
  rows.replaceChildren(
    ...Object.keys(PART_LABELS).map((part) => {
      const row = fromTemplate('setup-row');
      const { state: partState, note } = s[part];
      const look = PART_STATE[partState] || PART_STATE.error;
      row.dataset.state = partState;
      row.querySelector('.slabel').textContent = PART_LABELS[part];
      row.querySelector('.sstate').textContent = look.text;
      row.querySelector('.snote').textContent = note || '';
      const btn = row.querySelector('.sbtn');
      btn.hidden = !look.action;
      btn.textContent = look.button || '';
      btn.addEventListener('click', () => applySetup(look.action, [part]));
      return row;
    }),
  );
  document.querySelector('#setup .setup-files').textContent = [s.files.claude, s.files.codex, s.streamdeck.state !== 'unavailable' && s.files.streamdeck].filter(Boolean).join('\n');
  // The gear carries a dot while something is ours but out of date (the app moved, an older version wrote it).
  $('gear').classList.toggle('needs-update', Object.keys(PART_LABELS).some((p) => s[p].state === 'outdated'));
}

async function applySetup(action, parts) {
  const msg = document.querySelector('#setup .setup-msg');
  for (const b of document.querySelectorAll('#setup .sbtn')) b.disabled = true;
  const result = await bridge.setupApply(action, parts);
  if (result?.ok) {
    renderSetup(result.status);
    const lines = [...result.changed.map((f) => `updated ${f}`), ...result.backups.map((b) => `backup ${b}`), ...result.messages];
    msg.textContent = lines.join('\n') || 'nothing to change';
    msg.dataset.kind = result.messages.length ? 'action' : 'ok';
  } else {
    msg.textContent = result?.error || 'failed';
    msg.dataset.kind = 'error';
    for (const b of document.querySelectorAll('#setup .sbtn')) b.disabled = false;
  }
  msg.hidden = false;
}

async function showSetup(open) {
  $('setup').hidden = !open;
  $('gear').setAttribute('aria-expanded', String(open));
  if (open) {
    document.querySelector('#setup .setup-msg').hidden = true;
    renderSetup(await bridge.setupStatus());
  }
}

// ---- main loop ----

function render() {
  if (!state) return;
  const now = Date.now();
  const approvals = state.approvals || [];
  renderUsage(now);
  renderWindows(now);
  renderApprovals(approvals, now);
  const open = renderNeeds();
  renderNoticed();
  $('needs-sec').hidden = approvals.length === 0 && (state.orchestrator?.digest?.needsYou || []).length === 0;
  renderHead(now, approvals.length, open);
}

// panel=1: the server runs the digest only while a panel is open to read it.
const events = new EventSource('/api/events?panel=1');
let serverStartedAt = null;
events.addEventListener('state', (e) => {
  state = JSON.parse(e.data);
  // Another server took over (the Stream Deck's, or a restart). It has its own
  // token, and this page still carries the old one.
  if (serverStartedAt !== null && state.startedAt !== serverStartedAt) return location.reload();
  serverStartedAt = state.startedAt;
  $('conn').hidden = true;
  render();
});
events.onerror = () => {
  $('conn').hidden = false;
  // Pending requests die with the server; their hooks fall back to the terminal.
  if (state) {
    state.approvals = [];
    render();
  }
};
setInterval(render, 1000);
setText($('when'), new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short' }));

if (bridge) {
  document.body.classList.add('in-app');
  const pin = $('pin');
  const showPin = (on) => pin.setAttribute('aria-pressed', String(Boolean(on)));
  bridge.isPinned().then(showPin);
  pin.addEventListener('click', async () => showPin(await bridge.setPinned(pin.getAttribute('aria-pressed') !== 'true')));
  $('min').addEventListener('click', () => bridge.minimize());
  $('close').addEventListener('click', () => bridge.close());
  $('gear').addEventListener('click', () => showSetup($('setup').hidden));
  $('setup-close').addEventListener('click', () => showSetup(false));
  // First run (nothing connected yet) or /#setup: start with the connections open.
  bridge.setupStatus().then((s) => {
    renderSetup(s);
    const available = Object.keys(PART_LABELS).filter((p) => s[p].state !== 'unavailable');
    if (location.hash === '#setup' || (available.length && available.every((p) => s[p].state === 'off'))) showSetup(true);
  });
}
