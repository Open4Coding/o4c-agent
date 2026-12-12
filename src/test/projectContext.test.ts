import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  chooseWorkDir,
  findProjectRoot,
  isHomeDir,
  ensureTrusted,
  resolveO4cMd,
  sessionsDirFor,
  logsDirFor,
} from '../session/projectContext.js';

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'o4c-project-test-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('findProjectRoot returns undefined when no .o4c exists anywhere above cwd', async () => {
  await withTempDir(async (dir) => {
    assert.equal(await findProjectRoot(dir), undefined);
  });
});

test('findProjectRoot finds .o4c at cwd itself', async () => {
  await withTempDir(async (dir) => {
    await mkdir(join(dir, '.o4c'), { recursive: true });
    assert.equal(await findProjectRoot(dir), dir);
  });
});

test('findProjectRoot finds .o4c at an ancestor when cwd is a nested subdirectory', async () => {
  await withTempDir(async (dir) => {
    await mkdir(join(dir, '.o4c'), { recursive: true });
    const nested = join(dir, 'packages', 'foo');
    await mkdir(nested, { recursive: true });
    assert.equal(await findProjectRoot(nested), dir);
  });
});

test('ensureTrusted reports trusted immediately when .o4c already exists, without prompting', async () => {
  await withTempDir(async (dir) => {
    await mkdir(join(dir, '.o4c'), { recursive: true });
    let promptCalled = false;
    const result = await ensureTrusted(dir, async () => {
      promptCalled = true;
      return 'yes';
    });
    assert.deepEqual(result, { trusted: true, projectRoot: dir });
    assert.equal(promptCalled, false);
  });
});

test('ensureTrusted does not prompt and stays untrusted when stdin is not a TTY', async () => {
  await withTempDir(async (dir) => {
    const original = process.stdin.isTTY;
    process.stdin.isTTY = false;
    try {
      let promptCalled = false;
      const result = await ensureTrusted(dir, async () => {
        promptCalled = true;
        return 'yes';
      });
      assert.deepEqual(result, { trusted: false, projectRoot: undefined });
      assert.equal(promptCalled, false);
    } finally {
      process.stdin.isTTY = original;
    }
  });
});

test('ensureTrusted never offers the home folder as a project, and creates nothing there', async () => {
  await withTempDir(async (dir) => {
    const original = process.stdin.isTTY;
    process.stdin.isTTY = true;
    const originalError = console.error;
    console.error = () => {};
    try {
      let promptCalled = false;
      const result = await ensureTrusted(dir, async () => {
        promptCalled = true;
        return 'y';
      }, undefined, undefined, dir);
      assert.deepEqual(result, { trusted: false, projectRoot: undefined });
      assert.equal(promptCalled, false);
      assert.equal(await stat(join(dir, '.o4c')).then(() => true, () => false), false);
    } finally {
      process.stdin.isTTY = original;
      console.error = originalError;
    }
  });
});

test('ensureTrusted creates .o4c and trusts on a "yes" answer, and never asks again after', async () => {
  await withTempDir(async (dir) => {
    const original = process.stdin.isTTY;
    process.stdin.isTTY = true;
    try {
      const result = await ensureTrusted(dir, async () => 'y');
      assert.deepEqual(result, { trusted: true, projectRoot: dir });

      let promptCalledAgain = false;
      const second = await ensureTrusted(dir, async () => {
        promptCalledAgain = true;
        return 'yes';
      });
      assert.deepEqual(second, { trusted: true, projectRoot: dir });
      assert.equal(promptCalledAgain, false);
    } finally {
      process.stdin.isTTY = original;
    }
  });
});

test('ensureTrusted seeds the new local config.json from the current global one on first trust (#1/#6 copy-on-trust)', async () => {
  const base = await mkdtemp(join(tmpdir(), 'o4c-project-test-'));
  try {
    const globalDir = join(base, 'global');
    const projectDir = join(base, 'project');
    await mkdir(globalDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(globalDir, 'config.json'), JSON.stringify({ theme: 'dark' }), 'utf-8');

    const original = process.stdin.isTTY;
    process.stdin.isTTY = true;
    try {
      const result = await ensureTrusted(projectDir, async () => 'y', globalDir);
      assert.deepEqual(result, { trusted: true, projectRoot: projectDir });

      const localRaw = await readFile(join(projectDir, '.o4c', 'config.json'), 'utf-8');
      assert.deepEqual(JSON.parse(localRaw), { theme: 'dark' });
    } finally {
      process.stdin.isTTY = original;
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('ensureTrusted leaves the project untrusted on a "no" answer, and does not create .o4c', async () => {
  await withTempDir(async (dir) => {
    const original = process.stdin.isTTY;
    process.stdin.isTTY = true;
    try {
      const result = await ensureTrusted(dir, async () => 'no');
      assert.deepEqual(result, { trusted: false, projectRoot: undefined });
      assert.equal(await findProjectRoot(dir), undefined);
    } finally {
      process.stdin.isTTY = original;
    }
  });
});

test('resolveO4cMd returns an empty string when no o4c.md exists at any level', async () => {
  await withTempDir(async (globalDir) => {
    await withTempDir(async (projectRoot) => {
      assert.equal(await resolveO4cMd(projectRoot, projectRoot, globalDir), '');
    });
  });
});

test('resolveO4cMd includes only the global file when that is all that exists', async () => {
  await withTempDir(async (globalDir) => {
    await writeFile(join(globalDir, 'o4c.md'), 'global notes');
    await withTempDir(async (projectRoot) => {
      const result = await resolveO4cMd(projectRoot, projectRoot, globalDir);
      assert.match(result, /global notes/);
    });
  });
});

test('resolveO4cMd concatenates global, project, and subproject levels in broadest-first order', async () => {
  await withTempDir(async (globalDir) => {
    await writeFile(join(globalDir, 'o4c.md'), 'GLOBAL_MARKER');
    await withTempDir(async (projectRoot) => {
      await writeFile(join(projectRoot, 'o4c.md'), 'PROJECT_MARKER');
      const subdir = join(projectRoot, 'packages', 'foo');
      await mkdir(subdir, { recursive: true });
      await writeFile(join(subdir, 'o4c.md'), 'SUBPROJECT_MARKER');

      const result = await resolveO4cMd(subdir, projectRoot, globalDir);
      const globalIdx = result.indexOf('GLOBAL_MARKER');
      const projectIdx = result.indexOf('PROJECT_MARKER');
      const subIdx = result.indexOf('SUBPROJECT_MARKER');
      assert.ok(globalIdx >= 0 && projectIdx > globalIdx && subIdx > projectIdx);
    });
  });
});

test('resolveO4cMd skips intermediate levels that have no o4c.md of their own', async () => {
  await withTempDir(async (globalDir) => {
    await withTempDir(async (projectRoot) => {
      await writeFile(join(projectRoot, 'o4c.md'), 'PROJECT_MARKER');
      // No o4c.md in the intermediate "packages" dir or in "foo" itself.
      const subdir = join(projectRoot, 'packages', 'foo');
      await mkdir(subdir, { recursive: true });

      const result = await resolveO4cMd(subdir, projectRoot, globalDir);
      assert.match(result, /PROJECT_MARKER/);
      assert.equal(result.split('--- o4c.md (').length - 1, 1); // exactly one section
    });
  });
});

test('ensureTrusted with a profile name seeds config.json from global deep-merged with the profile bundle', async () => {
  const base = await mkdtemp(join(tmpdir(), 'o4c-project-test-'));
  try {
    const globalDir = join(base, 'global');
    const projectDir = join(base, 'project');
    await mkdir(join(globalDir, 'profiles'), { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      join(globalDir, 'config.json'),
      JSON.stringify({ provider: 'anthropic', theme: 'dark' }),
    );
    await writeFile(
      join(globalDir, 'profiles', 'data-analysis.json'),
      JSON.stringify({ provider: 'local', activePlugins: ['csv-tools'] }),
    );

    const original = process.stdin.isTTY;
    process.stdin.isTTY = true;
    try {
      const result = await ensureTrusted(projectDir, async () => 'y', globalDir, 'data-analysis');
      assert.deepEqual(result, { trusted: true, projectRoot: projectDir });

      const localRaw = await readFile(join(projectDir, '.o4c', 'config.json'), 'utf-8');
      // profile overrides global on conflicting keys (provider), global-only keys pass through
      // (theme), profile-only keys are added (activePlugins).
      assert.deepEqual(JSON.parse(localRaw), {
        provider: 'local',
        theme: 'dark',
        activePlugins: ['csv-tools'],
      });

      const profileRecordRaw = await readFile(join(projectDir, '.o4c', '.profile.json'), 'utf-8');
      const profileRecord = JSON.parse(profileRecordRaw);
      assert.equal(profileRecord.name, 'data-analysis');
      assert.ok(typeof profileRecord.appliedAt === 'string' && profileRecord.appliedAt.length > 0);
    } finally {
      process.stdin.isTTY = original;
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('ensureTrusted throws for a profile name that does not exist, and does not trust the project', async () => {
  const base = await mkdtemp(join(tmpdir(), 'o4c-project-test-'));
  try {
    const globalDir = join(base, 'global');
    const projectDir = join(base, 'project');
    await mkdir(globalDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });

    const original = process.stdin.isTTY;
    process.stdin.isTTY = true;
    try {
      await assert.rejects(() =>
        ensureTrusted(projectDir, async () => 'y', globalDir, 'no-such-profile'),
      );
      // The project must not have been silently trusted on a bad profile name.
      assert.equal(await findProjectRoot(projectDir), undefined);
    } finally {
      process.stdin.isTTY = original;
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('ensureTrusted with no profile name does not create .profile.json', async () => {
  await withTempDir(async (dir) => {
    const original = process.stdin.isTTY;
    process.stdin.isTTY = true;
    try {
      await ensureTrusted(dir, async () => 'y');
      await assert.rejects(() => readFile(join(dir, '.o4c', '.profile.json'), 'utf-8'));
    } finally {
      process.stdin.isTTY = original;
    }
  });
});

test('sessionsDirFor and logsDirFor point into .o4c/ under the project root when trusted', () => {
  const root = join(tmpdir(), 'fake-project');
  assert.equal(sessionsDirFor(root), join(root, '.o4c', 'sessions'));
  assert.equal(logsDirFor(root), join(root, '.o4c', 'logs'));
});

test('sessionsDirFor and logsDirFor fall back to the global dirs when untrusted', () => {
  assert.ok(sessionsDirFor(undefined).endsWith(join('.o4c', 'sessions')));
  assert.ok(logsDirFor(undefined).endsWith(join('.o4c', 'logs')));
});

test('isHomeDir: the home folder however it is spelled - case ignored on Windows and macOS, not on Linux', () => {
  assert.equal(isHomeDir('C:\\Users\\David', 'C:\\Users\\David', 'win32'), true);
  assert.equal(isHomeDir('c:\\users\\david\\', 'C:\\Users\\David', 'win32'), true);
  assert.equal(isHomeDir('C:\\Users\\David\\code', 'C:\\Users\\David', 'win32'), false);
  assert.equal(isHomeDir('/home/david', '/home/david', 'linux'), true);
  assert.equal(isHomeDir('/home/David', '/home/david', 'linux'), false);
});

test('chooseWorkDir: says why, refuses home again, takes ~/ paths, offers to create a missing folder, Enter quits', async () => {
  await withTempDir(async (home) => {
    await mkdir(join(home, 'proj'));
    await writeFile(join(home, 'notes.txt'), 'x');
    const said: string[] = [];
    const run = async (answers: string[]) => {
      const asked: string[] = [];
      const dir = await chooseWorkDir(async (q) => (asked.push(q), answers.shift() ?? ''), home, (l) => said.push(l));
      return { dir, asked };
    };

    const first = await run(['~', 'notes.txt', '~/proj']);
    assert.equal(first.dir, join(home, 'proj'));
    assert.match(said[0]!, /must be started in a project folder.*not in your home directory/);
    assert.ok(said.some((l) => /home directory again/.test(l)), 'home again is refused');
    assert.ok(said.some((l) => /is a file, not a folder/.test(l)));
    assert.match(first.asked[0]!, /Which directory do you want to work in\?[\s\S]*workDir> $/);

    const created = await run(['new-app', 'y']);
    assert.equal(created.dir, join(home, 'new-app'));
    assert.equal((await stat(join(home, 'new-app'))).isDirectory(), true);

    assert.equal((await run([''])).dir, undefined, 'Enter on its own quits');
  });
});
