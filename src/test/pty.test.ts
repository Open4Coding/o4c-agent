import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keyBytes, ptyTool, stopAllPty } from '../tools/pty.js';

after(stopAllPty);

test('key names map to the bytes a terminal sends', () => {
  assert.equal(keyBytes('enter'), '\r');
  assert.equal(keyBytes('Ctrl+C'), '\x03');
  assert.equal(keyBytes('ctrl+d'), '\x04');
  assert.equal(keyBytes('up'), '\x1b[A');
  assert.equal(keyBytes('hyper+x'), undefined);
});

/**
 * The screen once `pattern` shows up, or a failure naming what was there instead.
 *
 * Starting a program is not the same as it having printed anything: `start` returns when the
 * process is spawned, while node itself still has to boot and the script has to reach its first
 * `rl.prompt()`. On an idle machine that is a few milliseconds, so asserting on `start`'s own
 * output passed for a long time; under a loaded full-suite run it does not, and this test failed
 * three times on exactly that - the screen read back as the pty banner with an empty line 1.
 */
async function screenUntil(id: number, pattern: RegExp, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let screen = '';
  for (;;) {
    screen = await ptyTool.execute({ action: 'screen', id });
    if (pattern.test(screen)) return screen;
    if (Date.now() >= deadline) assert.fail(`${pattern} never appeared within ${timeoutMs}ms. Screen was:\n${screen}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('drives an interactive program: start, type, press enter, read the screen, stop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'o4c-pty-'));
  try {
    // A tiny line-oriented "REPL": prints a prompt, echoes each line doubled, quits on "bye".
    const script = join(dir, 'repl.mjs');
    writeFileSync(
      script,
      "import readline from 'node:readline'; const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'calc> ' }); rl.prompt(); rl.on('line', (l) => { if (l.trim() === 'bye') { console.log('ciao'); process.exit(0); } console.log('= ' + Number(l) * 2); rl.prompt(); });",
    );
    const started = await ptyTool.execute({ action: 'start', command: `node "${script}"` });
    const id = Number(/\[pty (\d+):/.exec(started)![1]);
    await screenUntil(id, /calc>/);
    const after21 = await ptyTool.execute({ action: 'send', id, text: '21', keys: ['enter'] });
    assert.match(after21, /cursor row \d+, col \d+/);
    // Same race on the way back: the line is echoed when the child gets round to it, not when
    // `send` returns.
    await screenUntil(id, /= 42/);
    assert.match(await ptyTool.execute({ action: 'send', id, keys: ['warp'] }), /Unknown key: warp/);
    await ptyTool.execute({ action: 'send', id, text: 'bye', keys: ['enter'] });
    await screenUntil(id, /ciao/);
    assert.equal(await ptyTool.execute({ action: 'stop', id }), `pty ${id} stopped.`);
    assert.match(await ptyTool.execute({ action: 'screen', id }), /No pty session/);
  } finally {
    stopAllPty();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the pty tool is mutating, so every mode treats it like run_shell', () => {
  assert.equal(ptyTool.mutating, true);
});
