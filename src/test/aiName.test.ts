import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AI_NAME_MAX, aiNameIn, parseAiName } from '../session/aiName.js';

test('parseAiName trims and squeezes spaces, and refuses empty, multi-line and over-long names', () => {
  assert.deepEqual(parseAiName('  Big   Phoebe '), { ok: true, name: 'Big Phoebe' });
  assert.equal(parseAiName('   ').ok, false);
  assert.equal(parseAiName('a\u0007b').ok, false);
  assert.equal(parseAiName('x'.repeat(AI_NAME_MAX)).ok, true);
  assert.equal(parseAiName('x'.repeat(AI_NAME_MAX + 1)).ok, false);
});

test('aiNameIn reads a config value, ignoring anything that is not a usable name', () => {
  assert.equal(aiNameIn('Phoebe'), 'Phoebe');
  assert.equal(aiNameIn(undefined), undefined);
  assert.equal(aiNameIn(42), undefined);
  assert.equal(aiNameIn(''), undefined);
});
