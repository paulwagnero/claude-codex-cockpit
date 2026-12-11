'use strict';
// A BUG-*.md report as the description of its Jira ticket, for the Copy for
// Jira key. The same rules as Read-BugFile in jira-bulk's jira_create_bugs.ps1,
// so a paste reads exactly like a ticket that tool creates:
//
//   - only Steps to reproduce, Actual result and Expected result
//   - steps numbered 1, 2, 3, the first one the bare "Log in to ..." line
//   - one sentence per line, none ending in a full stop (one inside quoted
//     screen text stays)
//   - no em dash, en dash, ellipsis or Markdown, and a title of 70 characters
//     at most with no [Area] prefix
//
// A report that breaks a rule is refused with the reason, never patched up:
// the fix belongs in the report. Pure, so the tests can check it.

const TITLE_LIMIT = 70;
const HEADERS = ['Steps to reproduce', 'Actual result', 'Expected result'];

class ReportError extends Error {
  // short: what the key has room for; message: the whole reason, for the log.
  constructor(short, message) {
    super(message);
    this.short = short;
  }
}

function sectionLines(lines, header, stops) {
  const start = lines.findIndex((l) => l.trim() === header);
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (stops.includes(t) || /^(Notes|Evidence|Test data)$/.test(t) || /^Update, [0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(t)) break;
    out.push(lines[i]);
  }
  return out;
}

// A paragraph wrapped over several lines becomes one line.
function joinWrapped(lines) {
  return lines
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' ');
}

// At a full stop followed by a space and a capital letter, but not inside
// double quotes: "Forms is an Enterprise feature." stays whole.
function splitSentences(text) {
  const parts = [];
  let inQuote = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') inQuote = !inQuote;
    let end = c === '.' && !inQuote;
    if (c === '"' && !inQuote && i > 0 && text[i - 1] === '.') end = true;
    if (end && i + 2 < text.length && text[i + 1] === ' ' && isUpper(text[i + 2])) {
      parts.push(text.slice(start, i + 1).trim());
      start = i + 2;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

function removeEndStop(text) {
  let t = text.trim();
  if (t.endsWith('.') && !t.endsWith('..')) t = t.slice(0, -1).trimEnd();
  return t;
}

function checkLine(where, line) {
  if (!line) throw new ReportError(`empty line: ${where}`, `${where}: an empty line`);
  if (/[—–…]/.test(line)) throw new ReportError(`em dash: ${where}`, `${where}: contains an em dash, en dash or ellipsis: ${line}`);
  if (line.endsWith('.')) throw new ReportError(`full stop: ${where}`, `${where}: a sentence still ends with a full stop: ${line}`);
  if (/\*\*|^#|`/.test(line)) throw new ReportError(`markdown: ${where}`, `${where}: contains Markdown: ${line}`);
}

// { title, text }: the Summary field and the description, sections split by
// a blank line and lines by a line break, as jira_create_bugs.ps1 reads them back.
function jiraText(source) {
  const lines = String(source).replace(/^﻿/, '').split(/\r\n|\n|\r/);
  for (const header of HEADERS) {
    const count = lines.filter((l) => l.trim() === header).length;
    if (count === 0) throw new ReportError(`no ${header.split(' ')[0]} section`, `the report has no '${header}' section`);
    if (count > 1) throw new ReportError(`${header.split(' ')[0]} twice`, `the report has '${header}' twice`);
  }
  const first = lines.find((l) => l.trim());
  let rawTitle = first.trim();
  if (rawTitle.startsWith('#')) rawTitle = rawTitle.replace(/^#+/, '').trim();
  const title = removeEndStop(rawTitle.replace(/^\[[^\]]+\]\s*/, ''));
  if (title.startsWith('[')) throw new ReportError('title bracket', `the title still starts with a bracket: ${title}`);
  if (title.length > TITLE_LIMIT) throw new ReportError(`title ${title.length} chars`, `the title is ${title.length} characters, over ${TITLE_LIMIT}`);
  checkLine('title', title);
  if (lines.filter((l) => /^Severity:\s*\S/.test(l)).length !== 1) throw new ReportError('Severity line', "needs exactly one 'Severity:' line");

  const steps = [];
  let current = null;
  for (const l of sectionLines(lines, 'Steps to reproduce', ['Actual result'])) {
    const t = l.trim();
    if (!t) continue;
    const m = /^([0-9]+)\.\s+(.+)$/.exec(t);
    if (m) {
      if (current !== null) steps.push(current);
      if (Number(m[1]) !== steps.length + 1) throw new ReportError('step numbers', 'steps must be numbered 1, 2, 3 without gaps');
      current = m[2];
    } else if (current !== null && /^\s+\S/.test(l)) {
      current = `${current} ${t}`;
    } else {
      throw new ReportError('not a step', `a line in Steps to reproduce is not a numbered step: ${t}`);
    }
  }
  if (current !== null) steps.push(current);
  if (!steps.length) throw new ReportError('no steps', 'no steps');
  const cleanSteps = steps.map(removeEndStop);

  const actualText = joinWrapped(sectionLines(lines, 'Actual result', ['Expected result']));
  const expectedText = joinWrapped(sectionLines(lines, 'Expected result', []));
  if (!actualText) throw new ReportError('empty actual', 'Actual result is empty');
  if (!expectedText) throw new ReportError('empty expected', 'Expected result is empty');
  const actual = splitSentences(actualText).map(removeEndStop);
  const expected = splitSentences(expectedText).map(removeEndStop);

  cleanSteps.forEach((s, i) => checkLine(`step ${i + 1}`, s));
  actual.forEach((s) => checkLine('actual', s));
  expected.forEach((s) => checkLine('expected', s));
  if (!/^Log in to /.test(cleanSteps[0])) throw new ReportError('step 1 log in', 'step 1 must be the bare log-in line');

  const sections = [['Steps to reproduce'], cleanSteps.map((s, i) => `${i + 1}. ${s}`), ['Actual result'], actual, ['Expected result'], expected];
  return { title, text: sections.map((s) => s.join('\n')).join('\n\n') };
}

function isUpper(ch) {
  return ch !== ch.toLowerCase() && ch === ch.toUpperCase();
}

module.exports = { jiraText, ReportError, splitSentences };
