import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askField, askUserTool, setAskUserHandler, type AskField } from '../tools/askUser.js';

/** Plan 0006 C7: one question to the user; headless runs are told to decide. */

test('headless: the model is told nobody can answer and to state its assumption', async () => {
  setAskUserHandler(undefined);
  assert.match(await askUserTool.execute({ question: 'Which database?' }), /No user is available.*say in your final answer what you assumed/);
  assert.match(await askUserTool.execute({ question: '  ' }), /needs a "question"/);
});

test('interactive: the question and options reach the handler; the answer comes back', async () => {
  const seen: Array<[string, string[]]> = [];
  setAskUserHandler(async (q, options) => (seen.push([q, options]), 'Postgres'));
  try {
    assert.equal(await askUserTool.execute({ question: 'Which database?', options: ['Postgres', 'SQLite', ''] }), 'The user answered: Postgres');
    assert.deepEqual(seen, [['Which database?', ['Postgres', 'SQLite']]]);
    setAskUserHandler(async () => undefined);
    assert.match(await askUserTool.execute({ question: 'Name?' }), /did not answer\. Decide yourself/);
  } finally {
    setAskUserHandler(undefined);
  }
});

test('ask_user passes the model\'s label and hint through, so the prompt names what it wants', async () => {
  let seen: AskField | undefined;
  setAskUserHandler(async (_q, _o, _s, _f, field) => ((seen = field), 'mydb'));
  try {
    await askUserTool.execute({ question: 'Database name?', label: 'databaseName', hint: 'e.g. app_dev' });
    assert.deepEqual(seen, { label: 'databaseName', hint: 'e.g. app_dev' });
  } finally {
    setAskUserHandler(undefined);
  }
});

test('askField: a missing or messy label becomes reply, a missing hint gets a plain one', () => {
  assert.deepEqual(askField(undefined, undefined), { label: 'reply', hint: 'type your reply to the question above' });
  assert.equal(askField('database name>', '').label, 'databasename');
  assert.equal(askField('a very long label that is not a name at all, really not', '').label, 'reply');
  assert.equal(askField('portNumber', 'Enter for 8080\nsecond line').hint, 'Enter for 8080');
});
