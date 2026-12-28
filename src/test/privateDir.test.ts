import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { O4C_GITIGNORE_LINES, ensureO4cGitignore, privateDirFor } from '../session/projectContext.js';

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'o4c-private-'));
}

/** The `.o4c` of a fresh project directory. */
function o4cDir(root: string): string {
  const dir = join(root, '.o4c');
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('the secrets directory is .o4c/private, per project and globally', () => {
  assert.equal(privateDirFor('/p'), join('/p', '.o4c', 'private'));
  // No project: the global one, which is where a key shared across projects belongs.
  assert.equal(privateDirFor(undefined, '/home/u/.o4c'), join('/home/u/.o4c', 'private'));
  assert.equal(privateDirFor('/p', '/home/u/.o4c'), join('/p', '.o4c', 'private'));
});

test('ensureO4cGitignore keeps the secrets directory and the personal config out of git', async () => {
  const dir = o4cDir(tempRoot());
  await ensureO4cGitignore(dir);
  const body = readFileSync(join(dir, '.gitignore'), 'utf-8');
  for (const line of O4C_GITIGNORE_LINES) {
    assert.ok(
      body.split(/\r?\n/).includes(line),
      `${line} must be ignored - it holds secrets (see credentials.ts)`,
    );
  }
  // The shared config is deliberately NOT ignored: it is meant to be committed.
  assert.ok(!body.split(/\r?\n/).includes('config.json'), 'the shared config stays committable');
});

test('it is idempotent - repeated startups do not append the same lines again', async () => {
  const dir = o4cDir(tempRoot());
  await ensureO4cGitignore(dir);
  const first = readFileSync(join(dir, '.gitignore'), 'utf-8');
  await ensureO4cGitignore(dir);
  await ensureO4cGitignore(dir);
  assert.equal(readFileSync(join(dir, '.gitignore'), 'utf-8'), first);
});

test("it adds only what is missing and never rewrites the user's own rules", async () => {
  const dir = o4cDir(tempRoot());
  writeFileSync(join(dir, '.gitignore'), '# mine\nscratch/\nprivate/\n', 'utf-8');
  await ensureO4cGitignore(dir);
  const lines = readFileSync(join(dir, '.gitignore'), 'utf-8').split(/\r?\n/);
  assert.ok(lines.includes('# mine'), 'their comment survives');
  assert.ok(lines.includes('scratch/'), 'their rule survives');
  assert.equal(lines.filter((l) => l === 'private/').length, 1, 'no duplicate of a rule already there');
  assert.ok(lines.includes('config.local.json'), 'the missing one is added');
});

// The gap this closes: credentials.ts writes keys into config.local.json and the code called it
// "always gitignored", which held only because o4c's own repository lists .o4c/ in its root ignore
// file. A project that adopted o4c earlier has a committable file with keys in it; running any
// newer o4c in it now fixes that without the user doing anything.
test('an already-trusted project with no ignore file gets one', async () => {
  const dir = o4cDir(tempRoot());
  writeFileSync(join(dir, 'config.local.json'), '{"credentials":{"k":"secret"}}', 'utf-8');
  assert.ok(!existsSync(join(dir, '.gitignore')), 'starts with none, like a pre-existing project');
  await ensureO4cGitignore(dir);
  assert.ok(readFileSync(join(dir, '.gitignore'), 'utf-8').includes('config.local.json'));
});

test('an unwritable or missing directory is survivable, not a crashed session', async () => {
  // Nothing created: the path does not exist. ensureO4cGitignore creates it rather than throwing,
  // and on a genuinely unwritable path it swallows the error - a session must still start.
  const dir = join(tempRoot(), 'not-made-yet', '.o4c');
  await assert.doesNotReject(() => ensureO4cGitignore(dir));
});
