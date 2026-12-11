'use strict';
// A bug report as its Jira ticket's text: the rules of jira-bulk's
// jira_create_bugs.ps1, which the Copy for Jira key must match line for line.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { jiraText, ReportError, splitSentences } = require(path.join(__dirname, '..', 'streamdeck', 'io.github.paulwagnero.claude-codex-cockpit.sdPlugin', 'jira-text'));

const report = (over = {}) =>
  [
    over.title ?? '[Checkout] Delivery window defaults to 30, not 60.',
    '',
    'Tested by: Jane Doe',
    over.severity ?? 'Severity: Medium',
    'Environment: Staging',
    '',
    'Steps to reproduce',
    '',
    ...(over.steps ?? ['1. Log in to the shop', '2. Open the checkout page', '   and look at its settings.', '3. Read the Delivery window field.']),
    '',
    'Actual result',
    '',
    ...(over.actual ?? ['The field shows 30. The help text says "Defaults to 60." under it.', 'Nothing else changes.']),
    '',
    'Expected result',
    '',
    over.expected ?? 'The field shows 60.',
    '',
    'Notes',
    '',
    'The default in the settings is 60, so the form drops it.',
  ].join('\r\n');

test('only the steps, actual and expected result, as the ticket reads them', () => {
  const { title, text } = jiraText(report());
  assert.equal(title, 'Delivery window defaults to 30, not 60', 'no [Area] prefix, no closing full stop');
  assert.equal(
    text,
    [
      'Steps to reproduce',
      '',
      '1. Log in to the shop',
      '2. Open the checkout page and look at its settings',
      '3. Read the Delivery window field',
      '',
      'Actual result',
      '',
      'The field shows 30',
      'The help text says "Defaults to 60." under it',
      'Nothing else changes',
      '',
      'Expected result',
      '',
      'The field shows 60',
    ].join('\n'),
  );
  assert.doesNotMatch(text, /Notes|definition/, 'Notes stay in the repo');
});

test('a full stop inside quoted screen text stays, and splits no sentence', () => {
  assert.deepEqual(splitSentences('It says "Forms is an Enterprise feature." Then it closes.'), ['It says "Forms is an Enterprise feature."', 'Then it closes.']);
  assert.deepEqual(splitSentences('Version 2.1 is shown. Fine.'), ['Version 2.1 is shown.', 'Fine.']);
});

test('a report that breaks a rule is refused with the reason, not patched up', () => {
  const refused = (over) => {
    try {
      jiraText(report(over));
    } catch (err) {
      assert.ok(err instanceof ReportError, err.message);
      return err.short;
    }
    assert.fail('it was accepted');
  };
  assert.equal(refused({ actual: ['The field shows 30 — not 60.'] }), 'em dash: actual');
  assert.equal(refused({ steps: ['1. Log in to the app', '2. Click **Save**'] }), 'markdown: step 2');
  assert.equal(refused({ steps: ['1. Log in as an Admin', '2. Click Save'] }), 'step 1 log in');
  assert.equal(refused({ steps: ['1. Log in to the app', '3. Click Save'] }), 'step numbers');
  assert.equal(refused({ steps: ['1. Log in to the app', 'Click Save'] }), 'not a step');
  assert.equal(refused({ title: '[Checkout] ' + 'x'.repeat(71) }), 'title 71 chars');
  assert.equal(refused({ severity: 'Priority: Medium' }), 'Severity line');
  assert.equal(refused({ expected: '' }), 'empty expected');
  assert.equal(refused({ actual: ['The field shows 30..'] }), 'full stop: actual', 'two dots are not a sentence end to drop');
  assert.throws(() => jiraText('# A title\n\nSteps to reproduce\n\n1. Log in to x\n\nActual result\n\nx'), /no 'Expected result' section/);
});
