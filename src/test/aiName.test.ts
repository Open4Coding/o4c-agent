import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AI_NAME_MAX, DEFAULT_AI_NAME, aiNameIn, parseAiName } from '../session/aiName.js';
import { promptSections } from '../agent/systemPrompt.js';

/** The identity section as the model receives it. */
function identityText(aiName?: string): string {
  const sections = promptSections({ profile: 'default', tools: [], environment: [], aiName });
  return sections.find((s) => s.name === 'identity')!.text;
}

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

// The bug this covers: the name reached the startup screen and nothing else, so the screen said
// "My name is Glitch" while the model introduced itself as "o4c".
test('the model is told the name the startup screen shows, not the product name', () => {
  assert.match(identityText('Glitch'), /^You are Glitch, a coding agent/);
  assert.match(identityText('Phoebe'), /^You are Phoebe, a coding agent/);
  for (const name of ['Glitch', 'Phoebe']) {
    assert.ok(!identityText(name).includes('You are o4c'), 'the product name is not the assistant name');
  }
});

test('no name set falls back to the same default the splash shows', () => {
  assert.match(identityText(undefined), new RegExp(`^You are ${DEFAULT_AI_NAME}, a coding agent`));
  // Blank or whitespace-only is "unset", not a name made of spaces.
  assert.equal(identityText('   '), identityText(undefined));
});
