import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import stringWidth from 'string-width';
import { COMMANDS } from '../ui/slashCommand.js';
import { MODES } from '../ui/modePolicy.js';
import { sessionViewRows } from '../ui/SessionViewPicker.js';
import { thinkScopeRows } from '../ui/ThinkPicker.js';
import {
  LIST_CHROME_WIDTH,
  MARKER_WIDTH,
  MAX_NAME_COLUMN,
  MIN_DESCRIPTION_WIDTH,
  NAME_GAP,
  alignRow,
  descriptionColumn,
  partsFromLabel,
  wrapRow,
} from '../ui/SelectList.js';

// The rule for every dropdown / slash-choice window (also written in CLAUDE.md): a row's description is 1-3
// lines at a 100-column terminal, 3 only in extreme cases. Uses the list's own wrapRow, widths and alignment,
// so the test measures exactly what the list draws.
const REFERENCE_COLS = 100;
const MAX_LINES = 3;
const INNER = REFERENCE_COLS - LIST_CHROME_WIDTH;

interface Row {
  name: string;
  description: string;
}

/**
 * Lines one aligned row draws. The description starts at `column` and its wrapped lines hang there
 * too, so an aligned list has less room per line than a flat one - that is the cost of lining the
 * descriptions up, and this budget is what keeps it affordable.
 */
function wrappedLines(row: Row, column: number): number {
  return wrapRow(
    alignRow(row.name, row.description, column),
    INNER - MARKER_WIDTH,
    Math.max(1, INNER - (MARKER_WIDTH + column)),
  ).length;
}

/**
 * Every row of one list fits the budget, at the column the list would really use at this width -
 * so the check follows the column in and out as `MIN_DESCRIPTION_WIDTH` moves it.
 */
function checkList(label: string, rows: readonly Row[], cols: number = REFERENCE_COLS): void {
  const inner = cols - LIST_CHROME_WIDTH;
  const column = descriptionColumn(rows.map((r) => r.name), MAX_NAME_COLUMN, inner - MARKER_WIDTH);
  for (const row of rows) {
    const lines = wrapRow(
      alignRow(row.name, row.description, column),
      inner - MARKER_WIDTH,
      Math.max(1, inner - (MARKER_WIDTH + column)),
    ).length;
    assert.ok(
      lines <= MAX_LINES,
      `${label}: "${row.name}" wraps to ${lines} lines at ${cols} columns (description column ${column})`,
    );
  }
}

/**
 * The point of the whole two-column layout: within one list every description begins at the same
 * cell. A name that overhangs the column keeps a single space, the one allowed exception.
 */
function checkAligned(label: string, rows: readonly Row[]): void {
  const column = descriptionColumn(rows.map((r) => r.name), MAX_NAME_COLUMN, REFERENCE_COLS - LIST_CHROME_WIDTH - MARKER_WIDTH);
  for (const row of rows) {
    if (row.description === '') continue;
    const line = alignRow(row.name, row.description, column);
    const prefix = line.slice(0, line.length - row.description.length);
    const expected = stringWidth(row.name) >= column ? stringWidth(row.name) + 1 : column;
    assert.equal(
      stringWidth(prefix),
      expected,
      `${label}: "${row.name}" starts its description at ${stringWidth(prefix)}, not ${expected}`,
    );
  }
}

const commandRows: Row[] = COMMANDS.map((c) => ({
  name: [c.name, ...(c.aliases ?? [])].join(', '),
  description: c.description,
}));
const modeRows: Row[] = MODES.map((m) => ({ name: m.label, description: `${m.description} (current)` }));
const viewRows: Row[] = (['local', 'global'] as const).flatMap((scope) =>
  sessionViewRows(scope, 'compact').map((r) => ({ name: r.label, description: `${r.description} (current)` })),
);
// The longest form of each row: the model-cannot-deliver note and the (current) marker can both be
// appended at once, and the default row names the level it falls through to.
const thinkRows: Row[] = (['local', 'global'] as const).flatMap((scope) =>
  thinkScopeRows(scope, 'nothink').map((r) => ({
    name: r.label,
    description: `${r.description} (this model: xhigh) (current)`,
  })),
);

test('every slash command row stays within 3 lines at 100 columns', () => {
  checkList('slash command', commandRows);
});

test('every /mode row stays within 3 lines at 100 columns', () => {
  checkList('/mode', modeRows);
});

test('every session view row stays within 3 lines at 100 columns', () => {
  checkList('session view', viewRows);
});

test('every /set-think row stays within 3 lines at 100 columns', () => {
  checkList('/set-think', thinkRows);
});

// 100 columns is the floor the budget is written against, here and in CLAUDE.md. Below it the
// longest descriptions have never fitted in three lines - `/endpoint-add` takes four at 80 columns
// under the old flat layout too - so the sliding column is measured from 100 up, where the promise
// actually holds.
test('the budget holds at every terminal width from 100 columns up', () => {
  for (const cols of [100, 120, 160]) {
    checkList('slash command', commandRows, cols);
    checkList('/mode', modeRows, cols);
    checkList('session view', viewRows, cols);
    checkList('/set-think', thinkRows, cols);
  }
});

test('the column slides out on a wide terminal and pulls back in on a narrow one', () => {
  const names = ['/a-fairly-long-command-name', '/b'];
  const unconstrained = descriptionColumn(names);
  assert.equal(unconstrained, Math.min(27, MAX_NAME_COLUMN) + NAME_GAP);
  // Roomy: the names get the column they asked for.
  assert.equal(descriptionColumn(names, MAX_NAME_COLUMN, 160), unconstrained);
  // Tight: the description keeps MIN_DESCRIPTION_WIDTH and the column gives way.
  assert.equal(descriptionColumn(names, MAX_NAME_COLUMN, 80), 80 - MIN_DESCRIPTION_WIDTH);
  // Hopeless: never negative, and never past the gap.
  assert.equal(descriptionColumn(names, MAX_NAME_COLUMN, 10), NAME_GAP);
});

test('every list lines its descriptions up in one column', () => {
  checkAligned('slash command', commandRows);
  checkAligned('/mode', modeRows);
  checkAligned('session view', viewRows);
  checkAligned('/set-think', thinkRows);
});

test('the description column is the widest name plus the gap, capped so one long name cannot eat the row', () => {
  assert.equal(descriptionColumn(['/a', '/bbb', '/cc']), 4 + NAME_GAP);
  assert.equal(descriptionColumn([]), NAME_GAP);
  // A name past the cap stops the column growing for everyone else.
  assert.equal(descriptionColumn(['/x', 'y'.repeat(MAX_NAME_COLUMN + 30)]), MAX_NAME_COLUMN + NAME_GAP);
});

test('alignRow pads a name to the column, and an overhanging name costs only its own row', () => {
  assert.equal(alignRow('/go', 'run it', 8), '/go     run it');
  assert.equal(stringWidth(alignRow('/go', 'run it', 8).split('run it')[0]), 8);
  // At or past the column: a single space, rather than every other row losing width to this one.
  assert.equal(alignRow('/a-very-long-name', 'why', 8), '/a-very-long-name why');
  // A row with no description is just its name - no trailing padding left dangling.
  assert.equal(alignRow('/solo', '', 8), '/solo');
});

test('partsFromLabel splits one-string rows at the first spaced separator only', () => {
  assert.deepEqual(partsFromLabel('global - every project'), { name: 'global', description: 'every project' });
  assert.deepEqual(partsFromLabel('/all — lists them'), { name: '/all', description: 'lists them' });
  assert.deepEqual(partsFromLabel('[x] /set-mouse - toggles'), { name: '[x] /set-mouse', description: 'toggles' });
  // A hyphen inside a name has no spaces around it, so it is not a separator.
  assert.deepEqual(partsFromLabel('qwen3.8-27b'), { name: 'qwen3.8-27b', description: '' });
  assert.deepEqual(partsFromLabel('qwen3.8-27b - a model'), { name: 'qwen3.8-27b', description: 'a model' });
  // Only the first separator splits; later ones stay in the description.
  assert.deepEqual(partsFromLabel('a - b - c'), { name: 'a', description: 'b - c' });
});

test('the 100-column budget matches the list: 94 cells on the first line', () => {
  assert.equal(INNER - MARKER_WIDTH, 94);
  assert.equal(wrapRow('x'.repeat(94), INNER - MARKER_WIDTH, 92).length, 1);
  assert.equal(wrapRow('x'.repeat(95), INNER - MARKER_WIDTH, 92).length, 2);
});

// ConfirmDialog's two fixed one-word rows (No / Yes) are not a list that can wrap, so they draw their own marker.
const OWN_MARKER_ALLOWED = ['ConfirmDialog.tsx'];

test('no picker draws its own "> " marker - SelectList owns the marker column, so wrapped rows always hang in', () => {
  const uiDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'ui');
  const offenders = readdirSync(uiDir)
    .filter((f) => f.endsWith('.tsx') && f !== 'SelectList.tsx' && !OWN_MARKER_ALLOWED.includes(f))
    .filter((f) => /\?\s*'> '\s*:\s*' {2}'/.test(readFileSync(join(uiDir, f), 'utf-8')));
  assert.deepEqual(offenders, [], 'draw the row content only; SelectList draws the marker: ' + offenders.join(', '));
});

test('no picker glues its own name and description together instead of using the shared two columns', () => {
  const uiDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'ui');
  // ServerDownPicker's rows are plain sentences with no name/description split, so they stay on rowText.
  const flatRowsAllowed = ['ServerDownPicker.tsx'];
  const offenders = readdirSync(uiDir)
    .filter((f) => f.endsWith('.tsx') && f !== 'SelectList.tsx' && !flatRowsAllowed.includes(f))
    .filter((f) => /rowText=\{[\s\S]*?—/.test(readFileSync(join(uiDir, f), 'utf-8')));
  assert.deepEqual(offenders, [], 'use rowParts so the descriptions line up: ' + offenders.join(', '));
});
