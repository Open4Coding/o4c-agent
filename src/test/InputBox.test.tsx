import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { render } from 'ink-testing-library';
import stringWidth from 'string-width';
import { findHistoryMatch, fitHint, InputBox, resetPasteStoreForTests, sanitizeInputText } from '../ui/InputBox.js';

// The collapsed-paste store is module scope (see resetPasteStoreForTests' own comment), so without
// this one test's submit empties it out from under the next one.
beforeEach(resetPasteStoreForTests);

// Standard terminal escape/control sequences Ink's useInput parses into named keys. Built via
// String.fromCharCode rather than string-literal escapes so the exact bytes sent are unambiguous.
const ESC = String.fromCharCode(27);
const ENTER = String.fromCharCode(13);
const BACKSPACE = String.fromCharCode(127);
const UP = ESC + '[A';
const UP_ARROW = UP;
const DOWN = ESC + '[B';
const LEFT = ESC + '[D';
const RIGHT = ESC + '[C';
const CTRL_A = String.fromCharCode(1);
const CTRL_E = String.fromCharCode(5);
const CTRL_U = String.fromCharCode(21);
const CTRL_O = String.fromCharCode(15);
const CTRL_P = String.fromCharCode(16);
const CTRL_N = String.fromCharCode(14);
const PAGE_UP = ESC + '[5~';
const PAGE_DOWN = ESC + '[6~';
const CTRL_J = String.fromCharCode(10);
const ALT_ENTER = ESC + ENTER;
// The cursor cell's own SGR pair (InputBox.tsx's CURSOR_ON/CURSOR_OFF) - reverse video on, then
// off, which swaps the line's own colors for that one cell so the character under the cursor stays
// readable. Named here rather than inlined at each call site so a future change updates once.
const CURSOR_ON = `${ESC}[7m`;
const CURSOR_OFF = `${ESC}[27m`;
// Kitty keyboard protocol CSI-u form for codepoint 13 (return) with a modifier: parsing is
// purely pattern-based in Ink (see node_modules/ink/build/parse-keypress.js), independent of
// whether the app actually negotiated the protocol with a real terminal - so these bytes are
// exactly what a Kitty-speaking terminal would send for Ctrl+Enter/Shift+Enter, usable here
// without needing a real terminal to test against.
const KITTY_CTRL_ENTER = ESC + '[13;5u'; // modifier 5 = ctrl(4) + 1
const KITTY_SHIFT_ENTER = ESC + '[13;2u'; // modifier 2 = shift(1) + 1

// Ink's useInput subscribes to input inside a useEffect, which runs asynchronously after
// render() returns (and after each state-driven re-render) - not synchronously with it. Every
// write needs to happen after that effect has actually flushed, or the keystroke is dropped
// with no error at all (this is what caused every assertion here to see zero onSubmit calls
// on the first attempt at this test file).
// 30ms, not 10ms - React 19 + Ink 7's internal scheduling (useEffectEvent, discreteUpdates) takes
// measurably longer to settle a keypress into a committed state update than the previous stack
// did. Confirmed empirically: 10ms was flaky, 20ms was reliable in isolation; 30ms gives margin
// for real test-runner contention.
/**
 * Waits until `needle` appears in the rendered frame, instead of assuming a fixed delay was long
 * enough. A paste is buffered and flushed PASTE_SETTLE_MS after its last chunk, and React then has
 * to commit; under full-suite load that routinely outlasts any fixed wait, which made several of
 * these tests fail intermittently while passing every time in isolation. Returns the frame so the
 * caller asserts against the same one it waited on.

 * This and `until` below are now the ONLY ways this file waits. The fixed 300ms `settle()` helper
 * they replaced is gone, so there is nothing left here to reach for by habit.
 */
async function frameWith(lastFrame: () => string | undefined, needle: string): Promise<string> {
  let frame = '';
  for (let i = 0; i < 60 && !frame.includes(needle); i++) {
    await tick();
    frame = lastFrame() ?? '';
  }
  return frame;
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 30));
}

/**
 * Polls `check` instead of sleeping a fixed span, for the waits `frameWith` cannot phrase - "the
 * frame changed", "onSubmit has been called". Throws naming `what` rather than letting the
 * assertion after it fail against a stale frame, which is far harder to read.
 *
 * Why this exists: the `settle()` helper these replaced was a fixed 300ms, and on full-suite runs
 * that is sometimes not enough for a paste flush plus React's commit. What that produced was badly
 * misleading -
 * the keypress after the wait landed on a box that was still EMPTY, so "down-arrow clears the
 * paste, up-arrow recalls it" became "down-arrow on nothing", and the test failed claiming the
 * recalled entry had sent a placeholder when in truth there had never been a paste to recall.
 * Same lesson as NextUp item 33 on the App tests: wait for the thing, not for a number.
 */
async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await tick();
  }
  throw new Error('timed out waiting for ' + what);
}

async function type(stdin: { write: (data: string) => void }, text: string): Promise<void> {
  for (const ch of text) {
    stdin.write(ch);
    await tick();
  }
}

async function press(stdin: { write: (data: string) => void }, key: string): Promise<void> {
  stdin.write(key);
  await tick();
}

test('ctrl-O expands every collapsed paste in place, in order, and submit sends the full text', async () => {
  const submitted: string[] = [];
  const { stdin, lastFrame } = render(
    React.createElement(InputBox, { onSubmit: (v: string) => submitted.push(v) }),
  );
  const first = Array.from({ length: 7 }, (_, i) => `first ${i}`).join('\n');
  const second = Array.from({ length: 7 }, (_, i) => `second ${i}`).join('\n');
  // Each flush is waited for by its own placeholder number rather than by a fixed wait. This test
  // was the last of the paste flakes - green alone every time, failing on full-suite runs - and a
  // fixed 300ms wait was why: each paste is flushed PASTE_SETTLE_MS after its last chunk and React
  // then has to commit, and under load that outlasts the wait. `pasted #1` / `#2` are exact
  // (`pasteCounter` is reset per test by `resetPasteStoreForTests`), so there is no reason to guess
  // at a duration here. Same lesson as NextUp item 33 on the App tests.
  stdin.write(first);
  await frameWith(lastFrame, 'pasted #1');
  stdin.write(second);
  const collapsed = await frameWith(lastFrame, 'pasted #2');
  assert.ok(collapsed.includes('ctrl-O to view'), 'both pastes start out collapsed');

  await press(stdin, CTRL_O);
  // The box is a window onto the text, so only the rows around the cursor are visible. The cursor
  // lands at the end, so the tail of the second paste is what shows - which makes it the thing to
  // wait on, and the proof the expansion happened.
  const frame = await frameWith(lastFrame, 'second 6');
  assert.ok(frame.includes('second 6'), 'the end of the expanded text must be visible');
  assert.ok(!frame.includes('ctrl-O to view'), 'no placeholder may survive the expansion');
  assert.ok(frame.includes('more above'), 'the rows scrolled out above must be announced');

  stdin.write(ENTER);
  for (let i = 0; i < 60 && submitted.length === 0; i++) await tick();
  assert.equal(submitted[0], first + second, 'submit sends the full expanded text');
});

test('typing then pressing Enter submits the typed value and clears the box', async () => {
  const submitted: string[] = [];
  const { stdin, lastFrame } = render(
    React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }),
  );
  await tick();

  await type(stdin, 'hello world');
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['hello world']);
  assert.equal(lastFrame()?.includes('hello world'), false);
});

test('submitting an empty box calls onSubmit with an empty string (caller decides whether to ignore it)', async () => {
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['']);
});

test('backspace deletes the character before the cursor', async () => {
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await type(stdin, 'abc');
  await press(stdin, BACKSPACE);
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['ab']);
});

test('left/right arrows move the cursor so backspace and typing act at the right position', async () => {
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await type(stdin, 'ac');
  await press(stdin, LEFT);
  await type(stdin, 'b');
  await press(stdin, RIGHT);
  await type(stdin, 'd');
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['abcd']);
});

test('up/down arrow history recall cycles through previously submitted values', async () => {
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await type(stdin, 'first');
  await press(stdin, ENTER);
  await type(stdin, 'second');
  await press(stdin, ENTER);

  await press(stdin, UP);
  await press(stdin, UP);
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['first', 'second', 'first']);
});

test('initialHistory seeds submit-history recall on mount, as a /resume restart handoff would', async () => {
  const submitted: string[] = [];
  const { stdin } = render(
    React.createElement(InputBox, {
      onSubmit: (v) => submitted.push(v),
      initialHistory: ['from a previous process', 'also from before'],
    }),
  );
  await tick();

  await press(stdin, UP);
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['also from before']);
});

test('onHistoryChange fires with the updated array on every non-blank submit, for a caller to persist', async () => {
  const historySnapshots: string[][] = [];
  const { stdin } = render(
    React.createElement(InputBox, {
      onSubmit: () => {},
      onHistoryChange: (h) => historySnapshots.push([...h]),
    }),
  );
  await tick();

  await type(stdin, 'first');
  await press(stdin, ENTER);
  await type(stdin, 'second');
  await press(stdin, ENTER);
  await press(stdin, ENTER); // blank submit - must not fire onHistoryChange again

  assert.deepEqual(historySnapshots, [['first'], ['first', 'second']]);
});

test('onHistoryChange sees initialHistory-seeded entries too, so a later resave does not drop them', async () => {
  const historySnapshots: string[][] = [];
  const { stdin } = render(
    React.createElement(InputBox, {
      onSubmit: () => {},
      initialHistory: ['seeded'],
      onHistoryChange: (h) => historySnapshots.push([...h]),
    }),
  );
  await tick();

  await type(stdin, 'new one');
  await press(stdin, ENTER);

  assert.deepEqual(historySnapshots, [['seeded', 'new one']]);
});

test('down arrow past the newest history entry restores the in-progress draft, not empty', async () => {
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await type(stdin, 'submitted once');
  await press(stdin, ENTER);

  await type(stdin, 'draft in progress');
  await press(stdin, UP);
  await press(stdin, DOWN);
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['submitted once', 'draft in progress']);
});

test('down arrow on a fresh draft (not browsing history) clears the box and stores the draft into history', async () => {
  // Real bug found via hands-on testing, 2026-09-26: down-arrow while not already browsing
  // history (nothing recalled via up-arrow yet) and already on the box's last line used to just
  // do nothing - typed text got stuck with no way to clear it this way. Fixed to clear the box,
  // but not silently: the cleared text is pushed into history first (same push + onHistoryChange
  // call a real Enter-submit makes), so it's recallable later and reaches session persistence
  // the same way a submission would, rather than being discarded.
  const submitted: string[] = [];
  const historySnapshots: string[][] = [];
  const { stdin, lastFrame } = render(
    React.createElement(InputBox, {
      onSubmit: (v) => submitted.push(v),
      onHistoryChange: (h) => historySnapshots.push([...h]),
    }),
  );
  await tick();

  await type(stdin, 'an unsent draft');
  await press(stdin, DOWN);

  assert.equal(lastFrame()?.includes('an unsent draft'), false);
  assert.deepEqual(historySnapshots, [['an unsent draft']]);

  // Stored, not just cleared - recallable via up-arrow afterward like any other history entry.
  await press(stdin, UP);
  await press(stdin, ENTER);
  assert.deepEqual(submitted, ['an unsent draft']);
});

test('down arrow on an already-empty box (not browsing history) is a harmless no-op', async () => {
  const historySnapshots: string[][] = [];
  const { stdin } = render(
    React.createElement(InputBox, { onSubmit: () => {}, onHistoryChange: (h) => historySnapshots.push([...h]) }),
  );
  await tick();

  await press(stdin, DOWN);

  assert.deepEqual(historySnapshots, []);
});

test('Ctrl+A/E jump to the start/end of the buffer, Ctrl+U clears it entirely', async () => {
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await type(stdin, 'hello');
  await press(stdin, CTRL_A);
  await type(stdin, 'X');
  await press(stdin, CTRL_E);
  await type(stdin, 'Y');
  await press(stdin, CTRL_U);
  await type(stdin, 'clean');
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['clean']);
});

// Real Home/End escape sequences (not the Ctrl-A/Ctrl-E readline convention above), confirmed
// against this project's target terminal (Windows Terminal) with a raw-byte probe, the same way
// Tab vs. Shift+Tab was diagnosed - not guessed from a spec. Ink 7 parses these into native
// key.home/key.end itself; InputBox no longer needs to intercept the raw bytes.
const HOME = ESC + '[1~';
const END = ESC + '[4~';

test('Home/End jump to the start/end of a never-wrapped line (indistinguishable here from the whole buffer)', async () => {
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await type(stdin, 'hello');
  await press(stdin, HOME);
  await type(stdin, 'X');
  await press(stdin, END);
  await type(stdin, 'Y');
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['XhelloY']);
});

test('Home/End keep working after /set-style prefills and history recall, not just on a freshly mounted box', async () => {
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await type(stdin, 'first message');
  await press(stdin, ENTER);
  await press(stdin, UP); // recall it via history
  await press(stdin, HOME);
  await type(stdin, 'X');
  await press(stdin, END);
  await type(stdin, 'Y');
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['first message', 'Xfirst messageY']);
});

test('Home/End move within the current wrapped row, not the whole buffer, once the line has wrapped', async () => {
  // Regression test for David's correction: "home and end should move to the home and end of
  // the line, not the input text." Uses the same 96-column-wide, two-row-wrapped value as the
  // up/down wrapped-row tests below (94 'A's fill row 0 after the 2-column "> " prompt, "BBBB"
  // is all of row 1) - independently hand-verified with a standalone script before trusting
  // these expected strings, same discipline as the up/down tests.
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  const wrapped = `${'A'.repeat(94)}BBBB`;
  stdin.write(wrapped);
  await tick();

  // Ctrl-A (the unchanged, absolute-buffer-start binding - see the Ctrl-A/Ctrl-E test above)
  // gets the cursor onto row 0 at index 0. Pressing Home here would NOT do the same thing:
  // typing left the cursor at the end (row 1), and Home is row-scoped, so it would land on
  // row 1's own start (see the next test) rather than row 0's - Ctrl-A is what still reaches
  // across rows to the true buffer start.
  await press(stdin, CTRL_A); // cursor -> 0, row 0
  await press(stdin, END); // must stop at the end of row 0, not skip to the end of the buffer
  await type(stdin, 'Z');
  await press(stdin, ENTER);

  assert.deepEqual(submitted, [`${'A'.repeat(94)}Z${'BBBB'}`]);
});

test('Home then End on row 1 of a wrapped line round-trips to that row\'s start and end, not the buffer\'s', async () => {
  const submitted: string[] = [];
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  const wrapped = `${'A'.repeat(94)}BBBB`;
  stdin.write(wrapped);
  // Cursor at the end (98), row 1 - once the text is actually on screen, which is the part worth
  // waiting for: every keypress below is positional, so acting on an empty box proves nothing.
  await until(() => (lastFrame() ?? '').includes('BBBB'), 'the pasted row to render');

  await press(stdin, HOME); // row 1's home is index 94, the first 'B' - not index 0
  await type(stdin, 'Z'); // splits the B's: confirms Home actually moved the cursor
  await press(stdin, END); // row 1 is also the *last* row, so its end IS the buffer's end here
  await type(stdin, 'Q'); // appended at the very end, distinguishing this from the previous test
  await press(stdin, ENTER);

  assert.deepEqual(submitted, [`${'A'.repeat(94)}ZBBBBQ`]);
});

test('Ctrl+U only kills from line-start to the cursor, leaving text after it in place', async () => {
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await type(stdin, 'hello world');
  for (let i = 0; i < 6; i++) await press(stdin, LEFT); // cursor between "hello" and " world"
  await press(stdin, CTRL_U);
  await press(stdin, ENTER);

  assert.deepEqual(submitted, [' world']);
});

test('up-arrow right after Ctrl+U yanks the killed text back in at the cursor', async () => {
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await type(stdin, 'hello world');
  for (let i = 0; i < 6; i++) await press(stdin, LEFT); // cursor between "hello" and " world"
  await press(stdin, CTRL_U);
  await press(stdin, UP);
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['hello world']);
});

test('a second up-arrow after the yank is consumed falls through to normal history recall', async () => {
  // Checks the final submitted value only, not an intermediate lastFrame() snapshot - Ink's
  // reconciliation across two rapid state-updating keystrokes (Ctrl+U then Up) can be caught
  // mid-repaint by a frame snapshot one tick in, even though the underlying state is already
  // correct (confirmed by tracing it directly). If the kill ring wrongly yanked a *second* time
  // instead of falling through to history, the final value would be 'betabeta' or similar, not
  // a clean 'alpha' - so this still fully exercises the fallthrough without relying on a frame
  // captured at a fragile instant.
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await type(stdin, 'alpha');
  await press(stdin, ENTER);

  await type(stdin, 'beta');
  await press(stdin, CTRL_U); // cursor is at the end, kills the whole word
  await press(stdin, UP); // first up-arrow: yanks 'beta' back
  await press(stdin, UP); // kill ring is now empty: falls through to real history recall
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['alpha', 'alpha']);
});

test('the kill ring is cleared on submit, so it does not bleed into the next message', async () => {
  const submitted: string[] = [];
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await type(stdin, 'killed text');
  await press(stdin, CTRL_U);
  await press(stdin, ENTER); // submits '', and should clear the kill ring too

  await type(stdin, 'fresh');
  await press(stdin, UP); // no history yet and no kill ring - must be a no-op, not a stale yank

  assert.equal(lastFrame()?.includes('killed text'), false);
  await press(stdin, ENTER);
  assert.deepEqual(submitted, ['', 'fresh']);
});

test('editing works even when disabled=true, matching the type-ahead queueing design', async () => {
  const submitted: string[] = [];
  const { stdin } = render(
    React.createElement(InputBox, { disabled: true, onSubmit: (v) => submitted.push(v) }),
  );
  await tick();

  await type(stdin, 'queued message');
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['queued message']);
});

test('typing while disabled=true still shows up on screen - real bug found via direct user report', async () => {
  // "when this is thinking, the cursor disappears, you give it a prompt there is no cursor" -
  // disabled=true (the mid-turn "thinking" state) still genuinely accepts keystrokes for queueing
  // (the test above), so there must be visible evidence that typing is going somewhere.
  //
  // Rewritten 2026-10-12 (checklist item 19): this used to assert the painted cursor cell, which
  // no longer exists - the box positions the terminal's real cursor, which lives in an escape
  // outside the frame and cannot be seen from here at all. What IS still assertable, and is
  // closer to what David actually reported, is that the character appears. The cursor itself not
  // being gated on `disabled` is pinned by the code path instead: `setCursorPosition` keys off
  // `active`, never `disabled` - see InputBox's own comment, and the frame-stability test below.
  const { stdin, lastFrame } = render(React.createElement(InputBox, { disabled: true, onSubmit: () => {} }));
  await tick();

  await type(stdin, 'x');
  const frame = lastFrame() ?? '';
  assert.ok(frame.includes('> x'), `typed text must render while disabled: ${JSON.stringify(frame)}`);
});

// The test harness's fake Stdout (ink-testing-library) always reports 100 columns, fixed - see
// contentWidth() in InputBox.tsx: border (2) + paddingX*2 (2) = 4 columns of overhead, so content
// is 96 columns wide here. With `wrap="hard"` (fixed-width, no word-wrap, no character elision -
// confirmed directly against wrap-ansi itself before relying on it), row 0 of `prompt + value`
// holds exactly 96 characters: the 2-character "> " prompt plus the first 94 characters of
// `value`. A `value` of 94 'A's followed by "BBBB" therefore wraps into exactly two rows: row 0 is
// "> " + all 94 'A's, row 1 is "BBBB" alone - a value chosen specifically so the row 1 content
// (the B's) doesn't overlap the prompt at all, keeping the expected math unambiguous.
const WRAPPED_TWO_ROW_VALUE = `${'A'.repeat(94)}BBBB`;

test('up arrow moves the cursor up one wrapped row, preserving column, before ever touching history', async () => {
  const submitted: string[] = [];
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  // One paste-shaped write, not 98 individual keystrokes - matches how InputBox actually
  // receives a long single "line" (see the paste-sanitization test above) and keeps this test
  // fast. Cursor ends at the very end (index 98), which is row 1, column 4 (one past the last
  // "B") - column 4 on row 0 is the 3rd and 4th 'A' (columns 0-1 are the prompt itself).
  stdin.write(WRAPPED_TWO_ROW_VALUE);
  await until(() => (lastFrame() ?? '').includes('BBBB'), 'the pasted rows to render');

  await press(stdin, UP);
  // Landing on row 0 at column 4 means the cursor is now 2 characters into the 'A' run (column 4
  // minus the prompt's 2 columns) - typing a marker there must split the 'A's at exactly that
  // point, not land anywhere in the prompt or elsewhere in the run.
  await type(stdin, 'Z');
  await press(stdin, ENTER);

  assert.deepEqual(submitted, [`AAZ${'A'.repeat(92)}BBBB`]);
});

test('down arrow moves the cursor down one wrapped row, preserving column, before ever touching history', async () => {
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  stdin.write(WRAPPED_TWO_ROW_VALUE);
  await tick();
  // Ctrl-A (absolute buffer start), not Home - Home is row-scoped (see the dedicated Home/End
  // wrapped-row tests above) and typing left the cursor on row 1, so Home here would land on
  // row 1's own start instead of row 0's. Index 0 is column 2 on row 0 (columns 0-1 are the
  // "> " prompt itself). Right once moves to index 1, column 3.
  await press(stdin, CTRL_A);
  await press(stdin, RIGHT);
  // Column 3 on row 1 is index 97 of `value` (row 1 starts at value index 94, the first 'B') -
  // between the 3rd and 4th 'B'.
  await press(stdin, DOWN);
  await type(stdin, 'Z');
  await press(stdin, ENTER);

  assert.deepEqual(submitted, [`${'A'.repeat(94)}BBBZB`]);
});

test('up/down still fall through to history recall once already on the only (single-row) line', async () => {
  // Regression guard: the new wrapped-row movement above must not swallow up/down for the
  // overwhelming common case - short input that never wraps at all, where row 0 is both the
  // top and bottom row simultaneously. This is exactly the pre-existing history test above,
  // kept here as a belt-and-suspenders check right next to the new wrapped-row logic so a
  // future change to the row-movement guard's boundary condition (row > 0 / row < numRows - 1)
  // gets caught immediately if it accidentally starts intercepting the single-row case too.
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await type(stdin, 'first');
  await press(stdin, ENTER);
  await type(stdin, 'second');
  await press(stdin, ENTER);

  await press(stdin, UP);
  await press(stdin, UP);
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['first', 'second', 'first']);
});

test('a pasted chunk with embedded carriage returns is normalized to real newlines, preserving blank lines', async () => {
  // Regression test for two bugs found on the same code path, at two different points in this
  // plan. First (#3): a real terminal delivers a multi-line paste as ONE `input` string on ONE
  // `useInput` callback, with bare `\r` (not `\n`) as the line separator - confirmed via a raw
  // stdin capture of an actual paste. A literal `\r` written straight to the terminal doesn't
  // start a new line - it snaps the cursor back to column 0 of the *current* row - so leaving it
  // in `value` unconverted corrupted the rendered box (later "lines" overwrote the start of
  // earlier ones on the same row). Originally (before #5a existed) fixed by collapsing every run
  // of line breaks to a single space, since the box couldn't render more than one line yet.
  // Second (found once #5a made real multi-line editing possible): David reported that
  // space-collapsing as its own bug - "paste multi line does not maintain the cr lf" - pasting a
  // multi-line snippet should produce a multi-line entry now, not one long space-joined line.
  // Fixed: every `\r`/`\n` becomes a real `\n` instead (a Windows-style `\r\n` pair collapses to
  // just one `\n`, not two) - deliberately NOT collapsing runs of them, so a blank line in the
  // original content (a run of two bare `\r`s here) survives as a genuine blank line.
  const submitted: string[] = [];
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  stdin.write('line one\r\rline two\rline three');
  await until(() => (lastFrame() ?? '').includes('line three'), 'the paste to render');
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['line one\n\nline two\nline three']);
});

test('a pasted chunk with Windows-style CRLF line endings does not double every line', async () => {
  const submitted: string[] = [];
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  stdin.write('line one\r\nline two\r\nline three');
  await until(() => (lastFrame() ?? '').includes('line three'), 'the paste to render');
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['line one\nline two\nline three']);
});

test('a long pasted word repeated many times wraps at spaces in the rendered frame, not mid-word', async () => {
  // Regression test for David's live report: "the words wrap, the words get split in the
  // middle" - reproduced by pasting a long repeated word (matching his real repro: the same word
  // 20-40 times in a row) against the *pre-fix* code, which used <Text wrap="hard"> and split
  // "motherfather" mid-character at every row boundary. Fixed by switching to wrap="wrap" and
  // rewriting inputBoxLayout.ts's cursor math to match (see that module's own doc comment).
  // Checks the actual rendered frame, not just the math module, so it catches a real regression
  // in how InputBox.tsx wires wrap-ansi's output to the screen, not just in the math in isolation.
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: () => {} }));
  await tick();

  const pasted = Array(30).fill('motherfather').join(' ');
  stdin.write(pasted);
  // This read `tick(100)`, and this file's `tick` takes no argument - so it waited 30ms, which is
  // less than the 60ms paste debounce. The frame captured below was therefore the EMPTY box, whose
  // only token is the '>' prompt that the loop explicitly allows, so this test asserted nothing
  // whatsoever about word wrapping. Verified by probe before fixing it: at 30ms the frame does not
  // contain "motherfather" at all. Found via NextUp item 35, because `tick(100)` was one of the
  // type errors that surfaced the first time anything typechecked this file.
  await until(() => (lastFrame() ?? '').includes('motherfather'), 'the pasted words to render');

  const frame = lastFrame() ?? '';
  const contentLines = frame.split('\n').slice(1, -1); // drop the top/bottom border rows
  // Strip the border/padding chars and any inverse-video SGR codes, then every whitespace-separated
  // token on every text row must be the whole word "motherfather" - if it were still splitting
  // mid-word, some token would be a bare fragment like "mot".
  let wordRows = 0;
  for (const l of contentLines) {
    const stripped = l.replace(/\x1B\[[\d;]+m/g, '').replace(/^│/, '').replace(/│$/, '').trim();
    // The box's own chrome, not wrapped text: the scroll notices it prints when the value is
    // taller than the window. Now that this test sees a real frame, it sees those too.
    if (stripped.startsWith('…')) continue;
    const tokens = stripped.split(/\s+/).filter(Boolean);
    if (tokens.includes('motherfather')) wordRows++;
    for (const token of tokens) {
      // '>' is the box's own prompt marker (line 0 only), not a word-wrap fragment.
      assert.ok(
        token === 'motherfather' || token === '>',
        `found a word fragment in rendered line: "${stripped}"`,
      );
    }
  }
  // The guard this test never had, and the reason it stayed broken: with nothing on screen the
  // loop above passes without examining a single word. Several rows of the word is the whole
  // point - one row would not have wrapped at all.
  assert.ok(wordRows >= 2, `expected the pasted words to wrap over several rows, saw ${wordRows}`);
});

test('Ctrl+J inserts a literal newline instead of submitting', async () => {
  // Regression test for #4a: Ctrl+J (linefeed, 0x0A) is the universal newline-insertion
  // fallback that works on every terminal with zero protocol negotiation - unlike
  // Ctrl+Enter/Shift+Enter, it never even needs the Kitty keyboard protocol to be
  // distinguished from plain Enter.
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await type(stdin, 'line one');
  await press(stdin, CTRL_J);
  await type(stdin, 'line two');
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['line one\nline two']);
});

test('Alt+Enter inserts a literal newline instead of submitting', async () => {
  // Regression test for #4a: Alt+Enter arrives as the legacy "meta sends escape" sequence
  // (ESC + \r), which Ink parses as key.return + key.meta on virtually every terminal by
  // default - no Kitty protocol needed.
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await type(stdin, 'line one');
  await press(stdin, ALT_ENTER);
  await type(stdin, 'line two');
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['line one\nline two']);
});

test('Ctrl+Enter and Shift+Enter insert a literal newline on a Kitty-speaking terminal', async () => {
  // Regression test for #4a: on a terminal that speaks the Kitty keyboard protocol,
  // Ctrl+Enter/Shift+Enter arrive as CSI-u sequences carrying a real modifier bit for
  // codepoint 13 (return), which Ink parses into key.return + key.ctrl/key.shift - these two
  // combos are otherwise indistinguishable from plain Enter on any non-Kitty terminal.
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await type(stdin, 'one');
  await press(stdin, KITTY_CTRL_ENTER);
  await type(stdin, 'two');
  await press(stdin, KITTY_SHIFT_ENTER);
  await type(stdin, 'three');
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['one\ntwo\nthree']);
});

test('up-arrow moves the cursor within a short real multi-line draft instead of immediately recalling history', async () => {
  // Regression test for a real bug found via a live-terminal report (David: up/down "worked" for
  // him, but only because his test text happened to be long enough to wrap past the terminal
  // width by sheer character count): before inputBoxLayout.ts, Up/Down used a flat single-line
  // row formula with no idea an embedded '\n' forces a row break. For a SHORT multi-line draft
  // (well under one terminal-width row), the whole thing computed as "row 0" regardless of the
  // newline, so Up fell straight through to history recall and silently swapped out the
  // in-progress two-line draft instead of moving within it - reproduced directly against the
  // pre-fix code with ink-testing-library before this fix was written.
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await type(stdin, 'first');
  await press(stdin, ENTER);

  await type(stdin, 'line one');
  await press(stdin, CTRL_J);
  await type(stdin, 'line two');
  await press(stdin, UP);
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['first', 'line one\nline two']);
});

test('up-arrow reaches submit history only after exhausting a real multi-line draft\'s own lines', async () => {
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await type(stdin, 'first');
  await press(stdin, ENTER);

  await type(stdin, 'line one');
  await press(stdin, CTRL_J);
  await type(stdin, 'line two');
  await press(stdin, UP); // lands within "line one" - its own single row is the box's top row
  await press(stdin, UP); // already at the top - this one recalls history instead
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['first', 'first']);
});

test('Home/End on a real multi-line value stay within the current logical line, not the whole buffer', async () => {
  // Regression test: with real multi-line content now possible (#4a), David's original Home/End
  // semantics ("home and end should move to the home and end of the line, not the input text")
  // extend naturally to "the current logical line", not the whole multi-line buffer - jumping to
  // line 0 from line 1 would be exactly the bug those semantics were fixed to avoid, just at a
  // different scope.
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await type(stdin, 'aaa');
  await press(stdin, CTRL_J);
  await type(stdin, 'bbb');
  await press(stdin, HOME);
  await type(stdin, 'X');
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['aaa\nXbbb']);
});

test('Escape calls onEscape and never leaks a raw ESC byte into the value', async () => {
  // Regression test: confirmed directly against Ink's parser (parse-keypress.js) that a bare
  // Escape has no named `nonAlphanumericKeys` entry the way Tab/Home/End/arrows do, so its
  // `input` stays as the raw ESC byte and - if left unhandled - falls straight through to plain
  // character insertion instead of being cleared to ''. Used to cancel an in-flight turn (see
  // App.tsx's handleEscape) while the "Thinking..." spinner is up.
  const submitted: string[] = [];
  let escapeCount = 0;
  const { stdin } = render(
    React.createElement(InputBox, {
      onSubmit: (v) => submitted.push(v),
      onEscape: () => {
        escapeCount += 1;
      },
    }),
  );
  await tick();

  await type(stdin, 'hello');
  await press(stdin, ESC);
  await press(stdin, ENTER);

  assert.equal(escapeCount, 1);
  // If Escape had leaked through to character insertion, this would be 'hello\x1B' instead.
  assert.deepEqual(submitted, ['hello']);
});

test('Escape is swallowed even with no onEscape handler passed', async () => {
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();

  await type(stdin, 'hello');
  await press(stdin, ESC);
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['hello']);
});

test('the cursor cell renders on the content row, not spliced into the border below it', async () => {
  // Regression test for the "stray green box" bug: giving <Text> multiple separate
  // string/Text children (prompt, before, cursor, after, as four sibling expressions) could
  // push Ink's layout by one phantom row, splicing the cursor's inverse cell into the Box's
  // bottom border row instead of the content row - confirmed by capturing Ink's actual raw
  // output bytes both from a real terminal and from this same test harness. The fix
  // concatenates everything into one string before it ever reaches <Text>.
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: () => {} }));
  await tick();

  await type(stdin, '/');

  const lines = (lastFrame() ?? '').split('\n');
  const contentLine = lines[1] ?? '';
  // Strip color SGR codes (e.g. the border's `\x1B[37m`/`\x1B[39m`) before checking box-drawing
  // purity - whether the border is colored is unrelated to this regression test, and different
  // Ink/chalk versions detect terminal color support differently in this test harness. What
  // this is actually checking is that nothing else (like the cursor's cell) got spliced into
  // the border row.
  const borderLine = (lines[2] ?? '').replace(/\x1B\[[\d;]+m/g, '');
  // The border row must be untouched box-drawing characters only - no inverse-video escape
  // code and no bare space breaking up the run of dashes.
  assert.equal(/^╰─+╯$/.test(borderLine), true);
  // And the content itself is on the content row where it belongs.
  // The cursor-cell half of this assertion went away with the painted cursor (item 19); the
  // border-purity check above is the part that actually caught the phantom row, and it still does.
  assert.ok(contentLine.includes('> /'), `content row is "${contentLine}"`);
});

test('no reverse-video codes are emitted anywhere - the painted cursor cell is really gone', async () => {
  // A guard against the cell creeping back alongside the real cursor, which would render as a
  // solid block with a blinking cursor sitting on it. Checklist item 19.
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: () => {} }));
  await tick();
  await type(stdin, 'hello');
  await press(stdin, LEFT);
  await press(stdin, CTRL_J);
  const frame = lastFrame() ?? '';
  assert.equal(frame.includes(CURSOR_ON), false, `reverse video found: ${JSON.stringify(frame)}`);
  assert.equal(frame.includes(CURSOR_OFF), false);
});

test('the cursor stays visible at the end of a non-final line, instead of vanishing on the invisible newline', async () => {
  // Regression test for David's live report: "go to the top line, and hit ctrl-j the cursor
  // disappears, it re-appears when you down arrow to the text moved down." Root cause:
  // highlighting the character AT the cursor is how this box fakes a cursor, and there's no
  // visible glyph to invert when that character is a real `\n` (end of a non-final logical
  // line) - the highlight SGR codes end up wrapping an invisible character, so the frame has no
  // visible highlight anywhere at all. Reproduced directly against the pre-fix code:
  // `frame.includes(CURSOR_ON)` was false the moment the cursor landed at the end of "line one",
  // even before pressing Ctrl+J again.
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: () => {} }));
  await tick();

  await type(stdin, 'line one');
  await press(stdin, CTRL_J);
  await type(stdin, 'line two');
  await press(stdin, CTRL_A); // absolute start (line 0)
  await press(stdin, END); // end of the current row - lands right before the '\n'

  const frame = lastFrame() ?? '';
  // WHERE the cursor lands is now asserted on the pure functions, in inputBoxLayout.test.ts - the
  // real cursor is an escape outside the frame and cannot be seen from here (item 19). What stays
  // visible, and is the other half of the fix, is that inserting the space did not CONSUME the
  // newline: "line one" still ends its own row and "line two" still starts a fresh one below it.
  // Had the space replaced the newline, these two would share a row.
  const lines = frame.split('\n');
  const lineOneIndex = lines.findIndex((l) => l.includes('line one'));
  const lineTwoIndex = lines.findIndex((l) => l.includes('line two'));
  assert.ok(lineOneIndex >= 0 && lineTwoIndex >= 0, `both lines must render: ${JSON.stringify(lines)}`);
  assert.equal(lineTwoIndex, lineOneIndex + 1, 'line two must be on the very next row, not merged');
});

test('the cursor stays on its own (empty) line, not several rows away, when several newlines are inserted in a row', async () => {
  // Regression test for David's own follow-up finding a real bug in the first attempt at the
  // fix above: "if 3 lines are inserted ctrl-j x 3 at the beginning and you up two... the green
  // box start moving down again." Three Ctrl+J presses at position 0 creates three consecutive
  // *empty* logical lines - each one's own "start" position is immediately its own '\n', with no
  // real character anywhere on that line at all. The first fix (look forward past every `\n` to
  // the next real character) skipped straight over all three empty lines and highlighted
  // unrelated content several rows below where the cursor logically was - the same "highlight
  // lands in the wrong row" shape as the very first bug this plan ever fixed (#2's stray green
  // box), reintroduced a different way. Corrected: the highlight is a space *inserted before*
  // the real `\n`, never skipping past it, so it always lands on the cursor's own actual row.
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: () => {} }));
  await tick();

  await type(stdin, 'original');
  await press(stdin, CTRL_A); // start of "original"
  await press(stdin, CTRL_J);
  await press(stdin, CTRL_J);
  await press(stdin, CTRL_J); // three empty lines now precede "original"
  await press(stdin, UP);
  await press(stdin, UP); // now on the second (empty) line, not the fourth ("original")

  const frame = lastFrame() ?? '';
  const lines = frame.split('\n');
  // Which row the cursor sits on is asserted on the pure functions now (inputBoxLayout.test.ts),
  // since the real cursor leaves no mark in the frame (item 19). The rendering half still worth
  // pinning here: the three empty lines genuinely exist as three empty rows, with "original"
  // below them. The first attempt at this fix collapsed them, which is how the cursor ended up
  // rows away from where it belonged.
  const originalIndex = lines.findIndex((l) => l.includes('original'));
  assert.ok(originalIndex >= 3, `"original" should sit below three empty rows: ${JSON.stringify(lines)}`);
  for (const row of lines.slice(originalIndex - 3, originalIndex)) {
    assert.equal(row.replace(/[^a-zA-Z0-9]/g, ''), '', `expected an empty content row, got "${row}"`);
  }
});

test('an idle input box does not repaint, enabled or disabled - the blink costs no frames', async () => {
  // This is the invariant that made `useCursor` worth doing rather than a timer. The cursor DOES
  // blink now, but the terminal blinks it: nothing here redraws, so an idle box at 80% of the
  // screen is not rewriting ~90 rows twice a second. A timer-driven blink would fail this.
  //
  // The cursor-visible half of this test is gone (item 19) - the real cursor is an escape appended
  // outside the frame, so there is nothing in `frames` to look for. Only a real terminal can
  // confirm it is on screen.
  for (const disabled of [false, true]) {
    const { frames } = render(React.createElement(InputBox, { disabled, onSubmit: () => {} }));
    await tick();
    const before = frames.length;
    await new Promise((resolve) => setTimeout(resolve, 1300)); // would have crossed two blink toggles
    assert.equal(frames.length, before, 'no repaints while idle (disabled=' + disabled + ')');
  }
});

// Front-end checklist #12's guard half. The line threshold alone missed the case the item was
// actually written about - "pasting a huge block (e.g. a stack trace)" - because one enormous line
// is still one line, so it sailed past the check and sat in `value` whole with nothing on screen
// saying how much had arrived.
test('a single enormous line is collapsed by SIZE, and says how many characters', async () => {
  resetPasteStoreForTests();
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: () => {} }));
  await tick();
  const oneHugeLine = 'x'.repeat(5000); // no newlines at all
  stdin.write(oneHugeLine);
  const frame = await frameWith(lastFrame, 'chars pasted #');
  // Characters, not lines: "1 lines pasted" would be nonsense for this case, and the size is the
  // only useful number in it.
  assert.ok(frame.includes('5,000 chars pasted #'), `placeholder should state the size: ${frame}`);
  assert.ok(frame.includes('ctrl-O to view'));
  assert.equal(frame.includes('lines pasted #'), false, 'must not describe this as lines');
});

test('submitting a size-collapsed paste still sends the whole text', async () => {
  // The guard is a DISPLAY measure. What Enter sends must be unchanged - a placeholder that
  // actually truncated the value would silently lose the thing the user pasted.
  resetPasteStoreForTests();
  const submitted: string[] = [];
  const { stdin, lastFrame } = render(
    React.createElement(InputBox, { onSubmit: (v: string) => submitted.push(v) }),
  );
  await tick();
  const oneHugeLine = 'y'.repeat(3000);
  stdin.write(oneHugeLine);
  await frameWith(lastFrame, 'chars pasted #');
  await press(stdin, ENTER);
  assert.deepEqual(submitted, [oneHugeLine]);
});

test('text just under both thresholds is left alone, so ordinary typing never collapses', async () => {
  // The other side of the guard: it must not fire on normal input. Four short lines is under the
  // line threshold, and well under 1200 characters.
  resetPasteStoreForTests();
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: () => {} }));
  await tick();
  stdin.write(`one\ntwo\nthree\nfour`);
  // Waited for by content rather than by a fixed delay - this file's own note at the top says to
  // prefer `frameWith` for exactly this reason, and a fixed tick is what made the first draft of
  // this test fail under load while passing alone.
  const frame = await frameWith(lastFrame, 'four');
  assert.equal(frame.includes('pasted #'), false, `should not collapse: ${frame}`);
});

test('a long pasted value keeps the rendered box within the terminal height and still shows the newest text', async () => {
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: () => {} }));
  const pasted = Array.from({ length: 300 }, (_, i) => `pasted line ${i}`).join('\n');
  await tick(); // useInput subscribes in an effect, after the first render
  stdin.write(pasted);
  const frame = await frameWith(lastFrame, 'lines pasted #');
  assert.ok(frame.split('\n').length < 30, `frame is ${frame.split('\n').length} rows, must stay under 30`);
  assert.ok(frame.includes('300 lines pasted'), 'the paste must show as its placeholder');
});

test('a pasted block of six or more lines shows as one placeholder, and submit sends the full text', async () => {
  const submitted: string[] = [];
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick(); // useInput subscribes in an effect, after the first render
  const pasted = Array.from({ length: 8 }, (_, i) => `pasted line ${i}`).join('\n');
  stdin.write(pasted);
  // Polled rather than waited on a fixed time: the paste buffer flushes PASTE_SETTLE_MS after
  // the last chunk and React then has to commit, which under full-suite load outlasts a fixed wait.
  let frame = '';
  for (let i = 0; i < 40 && !frame.includes('lines pasted #'); i++) {
    await tick();
    frame = lastFrame() ?? '';
  }
  assert.ok(frame.includes('8 lines pasted #') && frame.includes('ctrl-O to view'), 'placeholder must show');
  assert.equal(lastFrame()?.includes('pasted line 3'), false, 'the collapsed text must not show');
  await press(stdin, '\r');
  assert.equal(submitted[0], pasted, 'submit must send the full pasted text');
});

test('recalling a long history entry with the up arrow shows a placeholder, not the full text', async () => {
  const submitted: string[] = [];
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  const pasted = Array.from({ length: 9 }, (_, i) => `history line ${i}`).join('\n');
  await tick(); // useInput subscribes in an effect, after the first render
  stdin.write(pasted);
  await frameWith(lastFrame, 'lines pasted #');
  await press(stdin, ENTER);
  await press(stdin, UP_ARROW);
  const recalledFrame = await frameWith(lastFrame, '9 lines pasted');
  assert.ok(recalledFrame.includes('9 lines pasted'), 'recalled text must show as a placeholder');
  assert.equal(recalledFrame.includes('history line 4'), false, 'full recalled text must not be drawn');
  await press(stdin, '\r');
  assert.equal(submitted[1], pasted, 'submitting the recalled entry must send the full text');
});

test('a restored (prefill) long prompt submits its full text after ctrl-o or Enter', async () => {
  const submitted: string[] = [];
  const full = Array.from({ length: 9 }, (_, i) => `restored line ${i}`).join('\n');
  const { stdin, lastFrame } = render(
    React.createElement(InputBox, { onSubmit: (v) => submitted.push(v), prefill: { token: 1, text: full } }),
  );
  await tick();
  assert.ok(lastFrame()?.includes('9 lines pasted'), 'restored text must show as a placeholder');
  await press(stdin, '\r');
  assert.equal(submitted[0], full, 'submitting a restored placeholder must send the full text');
});

test('clearing a collapsed paste with down-arrow then recalling it again does not duplicate history or the placeholder', async () => {
  const submitted: string[] = [];
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  const pasted = Array.from({ length: 8 }, (_, i) => `cycle line ${i}`).join('\n');
  stdin.write(pasted);
  await frameWith(lastFrame, '8 lines pasted #');
  for (let i = 0; i < 3; i++) {
    await press(stdin, '\x1b[B');
    await press(stdin, '\x1b[A');
  }
  assert.ok(lastFrame()?.includes('8 lines pasted #'), 'recalled text is still a placeholder');
  await press(stdin, '\r');
  assert.equal(submitted[0], pasted, 'the full text must still be sent after repeated recall');
});

test('a collapsed paste cleared with down-arrow, then recalled after an Enter, still submits the full text', async () => {
  const submitted: string[] = [];
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  const pasted = Array.from({ length: 8 }, (_, i) => `recall line ${i}`).join('\n');
  stdin.write(pasted);
  // This is the test that caught the fixed-wait problem on a full run: the down-arrow below
  // sometimes hit an empty box, so there was no paste to clear and nothing to recall, and the
  // failure read as "sent a placeholder" when nothing had been pasted at all.
  await frameWith(lastFrame, '8 lines pasted #');
  await press(stdin, '\x1b[B');
  await press(stdin, '\r');
  await press(stdin, '\x1b[A');
  await press(stdin, '\r');
  assert.equal(submitted.at(-1), pasted, 'the recalled entry must send the full text, not its placeholder');
});

test('one paste that arrives as several chunks becomes a single placeholder and submits the full text', async () => {
  const submitted: string[] = [];
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  const lines = Array.from({ length: 8 }, (_, i) => `chunk line ${i}`);
  await tick(); // useInput subscribes in an effect, after the first render
  stdin.write(lines.slice(0, 4).join('\n'));
  stdin.write('\n' + lines.slice(4).join('\n'));
  const frame = await frameWith(lastFrame, 'lines pasted #');
  assert.equal((frame.match(/lines pasted #/g) ?? []).length, 1, 'chunks of one paste must form one placeholder');
  assert.ok(frame.includes('8 lines pasted'), 'the placeholder must count all eight lines');
  await press(stdin, '\r');
  assert.equal(submitted[0], lines.join('\n'), 'submit must send the whole paste');
});

test('a tab-indented paste never reaches the frame as a raw tab, and no frame line outgrows the terminal', async () => {
  // The stacked-input-box artifact: string-width scores a tab as zero columns, so Ink measures a
  // tab-indented line as fitting, never wraps it, and the raw tab reaches the terminal - which
  // expands it to the next tab stop. The line then occupies more rows than Ink counted, its
  // eraseLines() undercounts, and the top of the previous box is left on screen. Measured against
  // real Ink on a modelled terminal (inputBoxStacking.test.tsx, 2026-10-05): tab-indented input left two
  // stale rows per repaint; the same text space-indented left none.
  const { lastFrame, stdin } = render(React.createElement(InputBox, { onSubmit: () => {} }));
  await tick();
  // Four lines, under PASTE_COLLAPSE_LINES, so this renders in the box instead of collapsing.
  stdin.write('\tone\n\t\ttwo\n\tthree\n\t\t\tfour');
  await until(() => (lastFrame() ?? '').includes('        one'), 'the tab-indented paste to render');
  const frame = lastFrame() ?? '';
  assert.ok(!frame.includes('\t'), 'no raw tab may reach the rendered frame');
  assert.ok(frame.includes('        one'), 'a leading tab expands to the first tab stop');
  // ink-testing-library's stdout reports 100 columns.
  for (const line of frame.split('\n')) {
    const width = stringWidth(line);
    assert.ok(width <= 100, `frame line of width ${width} outgrows the 100-column terminal: ${JSON.stringify(line)}`);
  }
});

test('pasted ANSI escapes are stripped whole, not left behind as literal text', async () => {
  const submitted: string[] = [];
  const { lastFrame, stdin } = render(
    React.createElement(InputBox, { onSubmit: (v: string) => submitted.push(v) }),
  );
  await tick();
  stdin.write(`before${ESC}[31mRED${ESC}[0mafter`);
  // The rendered frame carries the cursor cell's own SGR pair, which can land mid-word and split
  // it, so these checks run against the frame with SGR codes removed. Polling rather than waiting a
  // fixed time: the paste buffer flushes PASTE_SETTLE_MS after the last chunk, and under full-suite
  // load that plus React's commit can outlast a single fixed wait.
  const sgr = new RegExp(`${ESC}\[[0-9;]*m`, 'g');
  const whole = (f: string) => ['before', 'RED', 'after'].every((part) => f.replace(sgr, '').includes(part));
  let frame = '';
  for (let i = 0; i < 40 && !whole(frame); i++) {
    await tick();
    frame = lastFrame() ?? '';
  }
  assert.ok(whole(frame), 'all of the pasted text must reach the box before Enter is pressed');
  assert.ok(!frame.includes('[31m') && !frame.includes('[0m'), 'the escape payload must not survive as text');
  await press(stdin, ENTER);
  // Order is asserted now. An ESC byte makes Ink's keypress parser split one write into several
  // same-tick useInput calls, and this used to come out as 'REDafterbefore' because every insert
  // read the caret from its own render closure. Fixed by holding the text and caret in one buffer
  // (see InputBuffer/edit in InputBox.tsx); if this ever reverts, this assertion catches it.
  const sent = submitted[0] ?? '';
  assert.ok(!sent.includes(ESC), 'no escape byte may survive into the submitted text');
  assert.equal(sent, 'beforeREDafter', 'same-tick inserts must land in the order they arrived');
});

test('sanitizeInputText expands tabs to real tab stops and drops stray control characters', () => {
  assert.equal(sanitizeInputText('a\tb'), 'a       b', 'a tab advances to column 8');
  assert.equal(sanitizeInputText('\tx'), '        x', 'a leading tab fills a whole stop');
  assert.equal(sanitizeInputText('abcdefgh\tx'), 'abcdefgh        x', 'a tab on a stop boundary advances a full stop');
  assert.equal(sanitizeInputText('a\tb\nc\td'), 'a       b\nc       d', 'each line counts columns from its own start');
  assert.equal(sanitizeInputText('a\u0007b\u0008c'), 'abc', 'BEL and BS are dropped');
  assert.equal(sanitizeInputText('a\r\nb\rc'), 'a\nb\nc', 'CRLF collapses to one newline, a bare CR becomes one');
  assert.equal(sanitizeInputText('plain text'), 'plain text', 'text needing nothing is returned unchanged');
});

test('PageUp and PageDown move by a window of rows, not by one row', async () => {
  const submitted: string[] = [];
  const { stdin, lastFrame } = render(
    React.createElement(InputBox, { onSubmit: (v: string) => submitted.push(v) }),
  );
  await tick();
  // Five lines, under PASTE_COLLAPSE_LINES, so the box holds the text itself.
  stdin.write(Array.from({ length: 5 }, (_, i) => `line ${i} ` + 'word '.repeat(25)).join('\n'));
  await until(() => (lastFrame() ?? '').includes('line 4'), 'the paste to render');
  const atEnd = lastFrame() ?? '';
  await press(stdin, PAGE_UP);
  await until(() => lastFrame() !== atEnd, 'PageUp to move the view');
  assert.notEqual(lastFrame(), atEnd, 'PageUp must move the view');
  await press(stdin, PAGE_DOWN);
  stdin.write(ENTER);
  await until(() => submitted.length > 0, 'the box to submit');
  assert.ok(submitted[0]?.startsWith('line 0'), 'paging must not alter the text');
});

test('ctrl-P and ctrl-N jump between paragraphs without touching history', async () => {
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v: string) => submitted.push(v) }));
  await tick();
  await type(stdin, 'aaa');
  await press(stdin, CTRL_J);
  await press(stdin, CTRL_J);
  await type(stdin, 'bbb');
  // Cursor is at the end of the second paragraph; ctrl-P goes to the first.
  await press(stdin, CTRL_P);
  await type(stdin, 'X');
  await press(stdin, ENTER);
  assert.equal(submitted[0], 'Xaaa\n\nbbb', 'ctrl-P must land at the start of the paragraph above');
});

test('ctrl-N from the first paragraph lands on the next one', async () => {
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v: string) => submitted.push(v) }));
  await tick();
  await type(stdin, 'aaa');
  await press(stdin, CTRL_J);
  await press(stdin, CTRL_J);
  await type(stdin, 'bbb');
  await press(stdin, CTRL_A); // to the very start
  await press(stdin, CTRL_N); // forward one paragraph
  await type(stdin, 'Y');
  await press(stdin, ENTER);
  assert.equal(submitted[0], 'aaa\n\nYbbb', 'ctrl-N must land at the start of the paragraph below');
});

test('the character under the cursor stays visible, not hidden by the highlight', async () => {
  // Regression: the cursor cell used to set an explicit amber BACKGROUND and leave the foreground
  // alone, but the whole line is already amber - so the character under the cursor was amber on
  // amber and invisible anywhere except the end of the text, where it sits on a space. Reverse
  // video (SGR 7/27) swaps the line's own colors for that one cell instead, so the character shows
  // in the terminal's background color.
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: () => {} }));
  await tick();
  await type(stdin, 'abc');
  await press(stdin, LEFT);
  await press(stdin, LEFT); // cursor now sits on 'b'
  const frame = lastFrame() ?? '';
  // The original complaint - "can we do a highlight of the cursor position in something that is a
  // different color so you can see the letter below?" - is answered outright by the real cursor:
  // there is no highlight to hide anything, so the character is simply drawn. What is left to
  // assert is that it IS drawn, and that no cursor-specific colour survives anywhere.
  assert.ok(frame.includes('> abc'), `the text must render in full: ${JSON.stringify(frame)}`);
  assert.equal(frame.includes('[48;2;'), false, 'no explicit background may be used for the cursor');
  assert.equal(frame.includes(CURSOR_ON), false, 'no reverse video may be used for the cursor');
});

test('a burst of keystrokes in one tick lands in the order it arrived', async () => {
  const submitted: string[] = [];
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: (v: string) => submitted.push(v) }));
  await tick();

  // A terminal delivers fast typing - and a paste that Ink's parser splits - as several useInput
  // calls in the SAME tick, before React re-renders. Every insert used to read the caret from its
  // own render closure, so they all inserted at the same offset and the text came out reversed.
  stdin.write('a');
  stdin.write('b');
  stdin.write('c');
  await until(() => (lastFrame() ?? '').includes('abc'), 'all three characters to land');
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['abc'], 'typing abc in one tick must not render cba');
});

test('a chunk and a keystroke in one tick keep their order', async () => {
  const submitted: string[] = [];
  const { stdin, lastFrame } = render(React.createElement(InputBox, { onSubmit: (v: string) => submitted.push(v) }));
  await tick();

  stdin.write('hello');
  stdin.write('X');
  await until(() => (lastFrame() ?? '').includes('helloX'), 'both writes to land');
  await press(stdin, ENTER);

  assert.deepEqual(submitted, ['helloX'], 'the later keystroke must land after the chunk');
});


// E8: Ctrl+R reverse history search.
const CTRL_R = String.fromCharCode(18);

test('Ctrl+R searches history newest first, Ctrl+R again goes older, Enter takes the match', async () => {
  const submitted: string[] = [];
  const { stdin, lastFrame } = render(
    React.createElement(InputBox, {
      onSubmit: (v) => submitted.push(v),
      initialHistory: ['run the tests', 'fix the parser', 'run the build'],
    }),
  );
  await tick();
  await press(stdin, CTRL_R);
  for (const ch of 'run') await press(stdin, ch);
  assert.match(lastFrame() ?? '', /history search.*"run": run the build/);
  await press(stdin, CTRL_R);
  assert.match(lastFrame() ?? '', /"run": run the tests/);
  await press(stdin, ENTER);
  assert.doesNotMatch(lastFrame() ?? '', /history search/);
  await press(stdin, ENTER);
  assert.deepEqual(submitted, ['run the tests']);
});

test('Esc cancels a Ctrl+R search and leaves the draft alone', async () => {
  const submitted: string[] = [];
  const { stdin, lastFrame } = render(
    React.createElement(InputBox, { onSubmit: (v) => submitted.push(v), initialHistory: ['older'] }),
  );
  await tick();
  await press(stdin, 'x');
  await press(stdin, CTRL_R);
  await press(stdin, 'o');
  await press(stdin, ESC);
  assert.doesNotMatch(lastFrame() ?? '', /history search/);
  await press(stdin, ENTER);
  assert.deepEqual(submitted, ['x']);
});

test('findHistoryMatch is case-insensitive and respects the from index', () => {
  const h = ['Alpha', 'beta', 'ALPHABET'];
  assert.deepEqual(findHistoryMatch(h, 'alpha', 3), { index: 2, text: 'ALPHABET' });
  assert.deepEqual(findHistoryMatch(h, 'alpha', 2), { index: 0, text: 'Alpha' });
  assert.equal(findHistoryMatch(h, 'gamma', 3), undefined);
});

// E15 (0002 item 18): a long draft survives history browsing and the bottom-edge down-arrow.
test('down arrow at the bottom of a multi-line draft leaves it alone instead of clearing it', async () => {
  const submitted: string[] = [];
  const { stdin } = render(React.createElement(InputBox, { onSubmit: (v) => submitted.push(v) }));
  await tick();
  await type(stdin, 'line one');
  await press(stdin, CTRL_J);
  await type(stdin, 'line two');
  await press(stdin, DOWN);
  await press(stdin, ENTER);
  assert.deepEqual(submitted, ['line one\nline two']);
});

test('an expanded draft comes back expanded after browsing history', async () => {
  const { stdin, lastFrame } = render(
    React.createElement(InputBox, { onSubmit: () => {}, initialHistory: ['older entry'] }),
  );
  const long = Array.from({ length: 40 }, (_, i) => `row ${i}`).join('\n');
  stdin.write(long);
  await frameWith(lastFrame, 'pasted #1');
  await press(stdin, CTRL_O);
  const expandedFrame = await frameWith(lastFrame, 'row 39');
  const expandedRows = expandedFrame.split('\n').length;
  await press(stdin, CTRL_A);
  await press(stdin, UP);
  await frameWith(lastFrame, 'older entry');
  await press(stdin, DOWN);
  const back = await frameWith(lastFrame, 'row 39');
  assert.equal(back.split('\n').length, expandedRows, 'same height as before - still expanded');
});

test('a hint shows dimmed after the prompt only while the box is empty, and is never submitted', async () => {
  const submitted: string[] = [];
  const { stdin, lastFrame } = render(
    React.createElement(InputBox, { prompt: 'gheWebsite> ', hint: 'octo-corp.ghe.com', onSubmit: (v) => submitted.push(v) }),
  );
  await tick();
  assert.match(lastFrame() ?? '', /gheWebsite> +octo-corp\.ghe\.com/);
  await type(stdin, 'acme');
  assert.equal((lastFrame() ?? '').includes('octo-corp'), false, 'typing replaces the hint');
  await press(stdin, ENTER);
  assert.deepEqual(submitted, ['acme']);
});

test('fitHint cuts a hint to the room left on the row', () => {
  assert.equal(fitHint('octo-corp.ghe.com', 40), 'octo-corp.ghe.com');
  assert.equal(fitHint('octo-corp.ghe.com', 6), 'octo-…');
  assert.equal(fitHint('octo-corp.ghe.com', 1), '');
});
