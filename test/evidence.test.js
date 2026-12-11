'use strict';
// Finding the evidence folder a QA session works in, for the Evidence key.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {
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
} = require('../server/evidence');
const { tempDir } = require('./helpers');

// A QA repo laid out the way the real one is: per-ticket case folders, dated
// run folders, one smoke run named after its date, and a copy in node_modules.
function qaRepo(t) {
  const root = tempDir(t);
  const dirs = {
    proj480: path.join(root, 'shop', 'test-cases', 'PROJ-480-checkout', 'evidence'),
    run: path.join(root, 'shop', 'qa-results', '20260929-091800-func-CORE-5668-staging-run3', 'evidence'),
    app710: path.join(root, 'app', 'qa-results', '20260914-app710-func', 'evidence'),
    smoke: path.join(root, 'app', 'test-cases', 'prod-smoke-2026-09-09', 'evidence'),
    vendored: path.join(root, 'node_modules', 'pkg', 'PROJ-480', 'evidence'),
  };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  return { root, ...dirs };
}

test('evidence folders named by a tool input or a message, relative or absolute', (t) => {
  const r = qaRepo(t);
  assert.deepEqual(evidenceFolders({ file_path: path.join(r.proj480, '03-error.png') }, r.root), [r.proj480]);
  assert.deepEqual(
    evidenceFolders({ filename: 'shop/test-cases/PROJ-480-checkout/evidence/04.png' }, r.root),
    [r.proj480],
    'relative to the session folder, with forward slashes',
  );
  assert.deepEqual(
    evidenceFolders({ command: `cp shot.png "app\\qa-results\\20260914-app710-func\\evidence\\01.png" && ls ${r.smoke}` }, r.root),
    [r.app710, r.smoke],
    'every one a command names, in order',
  );
  assert.deepEqual(evidenceFolders('the shots are in shop/test-cases/PROJ-480-checkout/evidence/ now', r.root), [r.proj480]);
});

test('paths that are not an evidence folder in use are left alone', (t) => {
  const r = qaRepo(t);
  assert.deepEqual(evidenceFolders({ file_path: path.join(r.root, 'no', 'such', 'evidence', 'x.png') }, r.root), [], 'a folder that does not exist');
  assert.deepEqual(
    evidenceFolders({ file_path: path.join(r.root, 'BUG.md'), content: 'see shop/test-cases/PROJ-480-checkout/evidence/01.png' }, r.root),
    [],
    "a file's contents are not a path the tool touched",
  );
  assert.deepEqual(evidenceFolders({ command: 'grep -r evidencefolder .' }, r.root), [], 'evidence has to be a whole folder name');
  assert.deepEqual(evidenceFolders('shop/test-cases/PROJ-480-checkout/evidence', ''), [], 'a relative path needs the session folder');
});

test('the ticket a folder is named after, and the tickets you typed', (t) => {
  const r = qaRepo(t);
  assert.equal(ticketInPath(r.proj480, r.root), 'PROJ-480');
  assert.equal(ticketInPath(r.run, r.root), 'CORE-5668');
  assert.equal(ticketInPath(r.app710, r.root), 'APP-710');
  assert.equal(ticketInPath(r.smoke, r.root), null, 'a date is not a ticket');
  assert.deepEqual(ticketsIn('/func proj-480, then retest WEB-9818 (UTF-8)'), ['PROJ-480', 'WEB-9818']);
});

test('a typed ticket finds its newest evidence folder, never one in node_modules', (t) => {
  const r = qaRepo(t);
  const older = path.join(r.root, 'shop', 'qa-results', '20260928-110422-func-CORE-5668-staging', 'evidence');
  fs.mkdirSync(older, { recursive: true });
  const past = new Date(Date.now() - 3600_000);
  fs.utimesSync(older, past, past);
  assert.equal(findTicketFolder(r.root, 'CORE-5668'), r.run, 'the newer of two runs');
  assert.equal(findTicketFolder(r.root, 'PROJ-480'), r.proj480);
  assert.equal(findTicketFolder(r.root, 'IOS-238'), null);
});

test('the walk of a session folder is reused for a minute', (t) => {
  const r = qaRepo(t);
  const cache = new Map();
  assert.equal(findTicketFolder(r.root, 'WEB-9733', cache, 1000), null);
  const late = path.join(r.root, 'shop', 'test-cases', 'WEB-9733-overtime', 'evidence');
  fs.mkdirSync(late, { recursive: true });
  assert.equal(findTicketFolder(r.root, 'WEB-9733', cache, 30_000), null, 'still the first walk');
  assert.equal(findTicketFolder(r.root, 'WEB-9733', cache, 62_000), late);
});

test('bug reports named by a tool, a reply or a prompt; bare names wait for the case folder', (t) => {
  const r = qaRepo(t);
  const caseFolder = path.dirname(r.proj480);
  const bug = path.join(caseFolder, 'BUG-checkout-defaults-to-30-not-60.md');
  fs.writeFileSync(bug, '# bug');
  assert.deepEqual(reportFiles({ file_path: bug, content: 'see BUG-other.md' }, r.root), [bug], 'the path the tool wrote, not names in its contents');
  assert.deepEqual(
    reportFiles('Report: shop/test-cases/PROJ-480-checkout/BUG-checkout-defaults-to-30-not-60.md.', r.root),
    [bug],
    'relative, with the full stop that ends the sentence',
  );
  assert.deepEqual(reportFiles('Written up as `BUG-checkout-defaults-to-30-not-60.md`', r.root), ['BUG-checkout-defaults-to-30-not-60.md']);
  assert.deepEqual(reportFiles('see [the report](shop/test-cases/PROJ-480-checkout/BUG-gone.md)', r.root), [], 'a path that is not there');
  assert.deepEqual(reportFiles('debug-notes.md and RUN-2026-10-01.md', r.root), [], 'only BUG-*.md');
  assert.equal(resolveReport('BUG-checkout-defaults-to-30-not-60.md', caseFolder), bug);
  assert.equal(resolveReport('BUG-checkout-defaults-to-30-not-60.md', r.root), null, 'not in that folder');
  assert.equal(resolveReport(bug, null), bug);
});

test('the newest bug report in a case folder, and what the key shows of it', (t) => {
  const r = qaRepo(t);
  const caseFolder = path.dirname(r.proj480);
  const older = path.join(caseFolder, 'BUG-older.md');
  const newer = path.join(caseFolder, 'BUG-rtw-editing-a-closed-sickness_sends-the-form.md');
  for (const f of [older, newer, path.join(caseFolder, 'RUN-2026-10-01.md')]) fs.writeFileSync(f, '');
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(older, past, past);
  assert.equal(newestReport(caseFolder), newer);
  assert.equal(newestReport(path.dirname(r.smoke)), null);
  const d = describeReport(newer, r.root);
  assert.equal(d.title, 'rtw editing a closed sickness sends the form');
  assert.equal(d.ticket, 'PROJ-480');
  assert.equal(describeReport(path.join(caseFolder, 'BUG-gone.md'), r.root), null);
});

test('a case folder named through its test case files, its XRAY-IMPORT.md or its cmd', (t) => {
  const r = qaRepo(t);
  const caseFolder = path.dirname(r.proj480);
  const tc = path.join(caseFolder, 'TC1_Verify_the_New_Settings_Show.csv');
  fs.writeFileSync(tc, '');
  assert.deepEqual(caseFolders({ file_path: tc, content: 'x' }, r.root), [caseFolder]);
  assert.deepEqual(caseFolders('Double-click shop/test-cases/PROJ-480-checkout/Create-Jira-Tests-PROJ-480.cmd.', r.root), [caseFolder], 'a folder that exists, even before the cmd does');
  assert.deepEqual(caseFolders('see XRAY-IMPORT.md and TC2_x.csv', r.root), [], 'bare names point at no folder');
  // The last line of a jira-bulk Tests run, pasted into the session.
  const steps = path.join(caseFolder, 'xray-steps-import-PROJ-480.csv');
  fs.writeFileSync(steps, '');
  assert.deepEqual(caseFolders(`Xray steps file, copied next to the cases: ${steps}`, r.root), [caseFolder], 'a pasted jira-bulk run names the case folder');
  assert.deepEqual(caseFolders({ file_path: path.join(caseFolder, 'inventory.json') }, r.root), [], 'other files in the folder are not test cases');
});

test('a case folder: how many cases, its cmd and its XRAY-IMPORT.md', (t) => {
  const r = qaRepo(t);
  const caseFolder = path.dirname(r.proj480);
  for (const f of ['TC1_a.csv', 'TC2_b.csv', 'TC10_c.csv', 'xray-steps-import-PROJ-480.csv', 'XRAY-IMPORT.md', 'Create-Jira-Tests-PROJ-480.cmd', 'Create-Jira-Bugs-PROJ-480.cmd']) {
    fs.writeFileSync(path.join(caseFolder, f), '');
  }
  const d = describeCases(caseFolder, r.root);
  assert.equal(d.count, 3, 'the TC files only');
  assert.equal(d.cmd, path.join(caseFolder, 'Create-Jira-Tests-PROJ-480.cmd'), 'the Tests cmd, not the Bugs one');
  assert.equal(d.xray, path.join(caseFolder, 'XRAY-IMPORT.md'));
  assert.equal(d.ticket, 'PROJ-480');
  assert.equal(describeCases(path.dirname(r.smoke), r.root), null, 'no cases and no cmd');
});

test('a folder: its label, its image count and its newest image', (t) => {
  const r = qaRepo(t);
  const first = path.join(r.proj480, '01-start.png');
  const newest = path.join(r.proj480, '02-error.jpg');
  fs.writeFileSync(first, '');
  fs.writeFileSync(newest, '');
  fs.writeFileSync(path.join(r.proj480, 'notes.md'), '');
  fs.mkdirSync(path.join(r.proj480, 'jira-checkout'));
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(first, past, past);
  const d = describeFolder(r.proj480, r.root);
  assert.equal(d.label, 'PROJ-480');
  assert.equal(d.images, 2, 'images only: not notes, not folders');
  assert.equal(d.newest, newest);
  assert.equal(describeFolder(r.smoke, r.root).label, 'prod-smoke-2026-09-09', 'no ticket: the name of the folder holding it');
  assert.equal(describeFolder(r.smoke, r.root).newest, null);
  assert.equal(describeFolder(path.join(r.root, 'gone'), r.root), null);
});

test('screenshots in subfolders count, as the bug rules keep them (jira-<bug>, runNN)', (t) => {
  const r = qaRepo(t);
  // As PROJ-547: nothing at the top, everything one or two folders down.
  const jira = path.join(r.app710, 'jira-second-save-NOT-FILED-YET');
  const run = path.join(r.app710, 'run01-dev', 'step-3');
  fs.mkdirSync(jira, { recursive: true });
  fs.mkdirSync(run, { recursive: true });
  const old = path.join(jira, '01-1oct-0900-form.png');
  const latest = path.join(run, '02-8oct-1340-error.png');
  for (const f of [old, latest, path.join(jira, '00-paste-as-jira-comment.txt')]) fs.writeFileSync(f, '');
  const past = new Date(Date.now() - 3600_000);
  fs.utimesSync(old, past, past);
  const d = describeFolder(r.app710, r.root);
  assert.equal(d.images, 2, 'both images, not the comment file');
  assert.equal(d.newest, latest, 'the newest is found two folders down');
});
