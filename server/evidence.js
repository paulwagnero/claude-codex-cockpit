'use strict';
// The evidence folder of the session you last typed into, and its bug report,
// for the Stream Deck's Evidence and Bug report keys.
//
// A QA session keeps its screenshots in a folder called "evidence" beside its
// test cases: shop\test-cases\PROJ-480-checkout\evidence. The transcript
// names that folder whenever a tool reads or writes something in it, so the
// last path seen is the folder in use. A session that hasn't touched one yet
// may have named its ticket ("/func PROJ-480"): then it is the newest evidence
// folder under the session's working folder with that ticket in its path.

const fs = require('fs');
const path = require('path');

const EVIDENCE = 'evidence';
const IMAGE = /\.(png|jpe?g|gif|webp|bmp)$/i;
const MAX_SCAN = 20_000; // characters of one string worth searching for paths
const INDEX_MS = 60 * 1000; // a walk of a working folder is reused this long
const WALK_DEPTH = 6;
const WALK_MAX_DIRS = 5000; // a session started in a home folder stays cheap
// Tool inputs that hold a file's contents rather than a path the tool touches:
// a report's "evidence/jira-x/02-error.png" is relative to the report.
const BODY_KEYS = new Set(['content', 'old_string', 'new_string', 'edits', 'body']);

// Bug reports sit in the case folder, beside its evidence folder:
// shop\test-cases\PROJ-480-checkout\BUG-<what goes wrong>.md
const REPORT = /^BUG-[^\\/]*\.md$/i;

// The strings in a message or a tool input that may be paths: each whole value
// (a file_path may hold spaces) and the words of longer text.
function candidatePaths(value, wanted) {
  const out = [];
  (function collect(v, depth) {
    if (typeof v === 'string') {
      if (!wanted(v)) return;
      const text = v.slice(0, MAX_SCAN);
      if (!text.includes('\n')) out.push(text.trim());
      out.push(...text.split(/[\s"'`<>|()[\],;=*]+/));
    } else if (v && typeof v === 'object' && depth < 3) {
      for (const [k, x] of Object.entries(v)) if (!BODY_KEYS.has(k)) collect(x, depth + 1);
    }
  })(value, 0);
  return out;
}

// Evidence folders that a message or a tool input names, as absolute paths of
// folders that exist, in the order they appear.
function evidenceFolders(value, cwd) {
  const found = [];
  for (const c of candidatePaths(value, (s) => /evidence/i.test(s))) {
    const folder = evidenceFolderOf(c, cwd);
    if (folder && !found.includes(folder)) found.push(folder);
  }
  return found;
}

// Bug reports that a message or a tool input names, in order: the absolute
// path of a file that exists, or a bare "BUG-x.md" for the case folder to
// settle later (resolveReport), since a reply often names just the file.
function reportFiles(value, cwd) {
  const found = [];
  for (const raw of candidatePaths(value, (s) => s.includes('BUG-'))) {
    const c = raw.replace(/[.:]+$/, '').replace(/^\/([a-z])\//i, '$1:/'); // a sentence's full stop; Git Bash's /c/
    const base = c.split(/[\\/]/).pop();
    if (!REPORT.test(base)) continue;
    let ref = base;
    if (base !== c) {
      const absolute = path.isAbsolute(c) || /^[a-z]:/i.test(c);
      if (!absolute && !cwd) continue;
      ref = path.resolve(absolute ? '' : cwd, c);
      if (!isFile(ref)) continue;
    }
    if (!found.includes(ref)) found.push(ref);
  }
  return found;
}

// Test cases sit in a case folder too, one CSV per case (TC1_Verify_....csv),
// beside XRAY-IMPORT.md and the one-click Create-Jira-Tests-<STORY>.cmd.
const CASE_FILE = /^(TC\d+[_-].*\.csv|XRAY-IMPORT\.md|xray-steps-import-.*\.csv|Create-Jira-Tests-.+\.cmd)$/i;
const TEST_CASE = /^TC\d+[_-].*\.csv$/i;
const TESTS_CMD = /^Create-Jira-Tests-.+\.cmd$/i;

// Case folders that a message or a tool input names through one of their
// files, as absolute paths of folders that exist. A bare file name points at
// no folder, so it doesn't count.
function caseFolders(value, cwd) {
  const found = [];
  // Every name CASE_FILE takes: xray-steps-import is what a pasted jira-bulk run ends with.
  for (const raw of candidatePaths(value, (s) => /TC\d|XRAY-IMPORT|xray-steps-import|Create-Jira-Tests/i.test(s))) {
    const c = raw.replace(/[.:]+$/, '').replace(/^\/([a-z])\//i, '$1:/');
    const base = c.split(/[\\/]/).pop();
    if (base === c || !CASE_FILE.test(base)) continue;
    const absolute = path.isAbsolute(c) || /^[a-z]:/i.test(c);
    if (!absolute && !cwd) continue;
    const folder = path.dirname(path.resolve(absolute ? '' : cwd, c));
    if (isDir(folder) && !found.includes(folder)) found.push(folder);
  }
  return found;
}

// What the keys show of a case folder: how many cases, when one last changed,
// and its Create-Jira-Tests cmd and XRAY-IMPORT.md when they exist. Null for
// a folder with neither cases nor a cmd.
function describeCases(folder, cwd) {
  let entries;
  try {
    entries = fs.readdirSync(folder, { withFileTypes: true });
  } catch {
    return null;
  }
  let count = 0;
  let at = null;
  let cmd = null;
  let cmdAt = null;
  let xray = null;
  for (const e of entries) {
    if (!e.isFile()) continue;
    const file = path.join(folder, e.name);
    if (TEST_CASE.test(e.name)) {
      count++;
      const m = mtime(file);
      if (m !== null && (at === null || m > at)) at = m;
    } else if (TESTS_CMD.test(e.name)) {
      const m = mtime(file);
      if (m !== null && (cmdAt === null || m > cmdAt)) [cmd, cmdAt] = [file, m];
    } else if (/^XRAY-IMPORT\.md$/i.test(e.name)) xray = file;
  }
  if (!count && !cmd) return null;
  return { folder, count, at, cmd, xray, ticket: ticketInPath(folder, cwd) };
}

// A reportFiles() entry as a file that exists, or null.
function resolveReport(ref, caseFolder) {
  if (!ref) return null;
  if (path.isAbsolute(ref)) return isFile(ref) ? ref : null;
  const inCase = caseFolder ? path.join(caseFolder, ref) : null;
  return inCase && isFile(inCase) ? inCase : null;
}

// The bug report changed last in a case folder, or null.
function newestReport(caseFolder) {
  let best = null;
  try {
    for (const e of fs.readdirSync(caseFolder, { withFileTypes: true })) {
      if (!e.isFile() || !REPORT.test(e.name)) continue;
      const file = path.join(caseFolder, e.name);
      const at = mtime(file);
      if (at !== null && (!best || at > best.at)) best = { file, at };
    }
  } catch {
    return null;
  }
  return best?.file ?? null;
}

// What the Bug report key shows: the ticket, the title from the file name
// ("BUG-rtw-editing-a-closed-sickness.md" -> "rtw editing a closed sickness")
// and when it last changed.
function describeReport(file, cwd) {
  const at = mtime(file);
  if (at === null) return null;
  const title = path.basename(file).replace(/^BUG-/i, '').replace(/\.md$/i, '').replace(/[-_]+/g, ' ').trim();
  return { file, title, ticket: ticketInPath(path.dirname(file), cwd), at };
}

// "shop/test-cases/PROJ-480/evidence/03.png" -> <cwd>\shop\test-cases\PROJ-480\evidence
function evidenceFolderOf(p, cwd) {
  if (!p || !/evidence/i.test(p)) return null;
  const parts = p.replace(/^\/([a-z])\//i, '$1:/').split(/[\\/]+/); // Git Bash writes C:\ as /c/
  const at = parts.findLastIndex((s) => s.toLowerCase() === EVIDENCE);
  if (at < 0) return null;
  const joined = parts.slice(0, at + 1).join(path.sep) || path.sep;
  const absolute = path.isAbsolute(joined) || /^[a-z]:/i.test(joined);
  if (!absolute && !cwd) return null;
  const folder = path.resolve(absolute ? '' : cwd, joined);
  return isDir(folder) ? folder : null;
}

// "PROJ-480", "app710", "CORE-5668": the ticket a folder's path is named after,
// from the folder closest to the evidence up. A date ("smoke-2026-09-09") is
// not a ticket.
const PATH_TICKET = /([A-Za-z]{2,10})-?(\d{2,6})(?!\d)/g;

function ticketInPath(folder, cwd) {
  const rel = cwd && isInside(folder, cwd) ? path.relative(cwd, folder) : folder;
  for (const segment of rel.split(/[\\/]+/).reverse()) {
    for (const m of segment.matchAll(PATH_TICKET)) {
      const rest = segment.slice(m.index + m[0].length);
      if (/^(19|20)\d\d$/.test(m[2]) && /^-\d\d/.test(rest)) continue;
      return `${m[1].toUpperCase()}-${m[2]}`;
    }
  }
  return null;
}

// Tickets you typed ("/func PROJ-480", "retest web-9818"), in order.
function ticketsIn(text) {
  return [...String(text ?? '').matchAll(/\b([A-Za-z]{2,10})-(\d{2,6})\b/g)].map((m) => `${m[1].toUpperCase()}-${m[2]}`);
}

// The newest evidence folder under cwd named after the ticket, or null.
// cache: a Map the caller keeps, so the walk runs once a minute at most.
function findTicketFolder(cwd, ticket, cache = new Map(), now = Date.now()) {
  if (!cwd || !ticket) return null;
  let index = cache.get(cwd);
  if (!index || now - index.at > INDEX_MS) {
    index = { at: now, folders: walkForEvidence(cwd).map((folder) => ({ folder, ticket: ticketInPath(folder, cwd) })) };
    cache.set(cwd, index);
  }
  let best = null;
  for (const f of index.folders) {
    if (f.ticket !== ticket) continue;
    const at = mtime(f.folder);
    if (at !== null && (!best || at > best.at)) best = { folder: f.folder, at };
  }
  return best?.folder ?? null;
}

function walkForEvidence(root) {
  const out = [];
  let visited = 0;
  (function walk(dir, depth) {
    if (++visited > WALK_MAX_DIRS) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.name.toLowerCase() === EVIDENCE) out.push(full);
      else if (depth < WALK_DEPTH) walk(full, depth + 1);
    }
  })(root, 1);
  return out;
}

// What the key shows: the folder's ticket (or the name of the folder holding
// it), how many images it holds and the newest one. Subfolders count: the bug
// rules keep a bug's screenshots in evidence\jira-<bug>\ and a run's in
// evidence\runNN-...\, so a story's evidence may have none at the top. Null
// when the folder is gone.
const SHOTS_DEPTH = 3;
const SHOTS_MAX_DIRS = 500;
function describeFolder(folder, cwd) {
  try {
    fs.readdirSync(folder);
  } catch {
    return null;
  }
  let images = 0;
  let newest = null;
  let newestAt = null;
  let dirs = 0;
  (function walk(dir, depth) {
    if (++dirs > SHOTS_MAX_DIRS) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < SHOTS_DEPTH) walk(full, depth + 1);
        continue;
      }
      if (!e.isFile() || !IMAGE.test(e.name)) continue;
      images++;
      const at = mtime(full);
      if (at !== null && (newestAt === null || at > newestAt)) [newest, newestAt] = [full, at];
    }
  })(folder, 0);
  return { folder, label: ticketInPath(folder, cwd) || path.basename(path.dirname(folder)), images, newest, newestAt };
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function mtime(p) {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return null;
  }
}

module.exports = {
  evidenceFolders,
  caseFolders,
  describeCases,
  reportFiles,
  resolveReport,
  newestReport,
  describeReport,
  ticketInPath,
  ticketsIn,
  findTicketFolder,
  describeFolder,
};
