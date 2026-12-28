import { readFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { basename, join, dirname, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { defaultSessionsDir } from './sessionStore.js';
import { defaultLogsDir } from './runLog.js';
import { seedLocalConfig } from './configStore.js';
import { loadProfile, recordAppliedProfile } from './profiles.js';
import { instructionFileIn, loadInstructionFile } from './instructionFiles.js';
import { findSolutionDir } from './solution.js';

export function defaultGlobalDir(): string {
  return join(homedir(), '.o4c');
}

/**
 * Where secrets go: API keys, tokens, anything that must not leave the machine. One place per
 * scope - the trusted project's own `.o4c/private/`, and `~/.o4c/private/` for keys that are the
 * same in every project.
 *
 * It is kept out of git by `ensureO4cGitignore`, which writes a `.gitignore` inside `.o4c/` itself
 * rather than editing the project's root one: self-contained, so the guarantee holds in a project
 * that has no `.gitignore`, one that is generated, or one nobody wants o4c writing to.
 */
export function privateDirFor(projectRoot: string | undefined, globalDir: string = defaultGlobalDir()): string {
  return projectRoot ? join(projectRoot, '.o4c', 'private') : join(globalDir, 'private');
}

/**
 * What `.o4c/.gitignore` must contain. `private/` is the secrets directory above;
 * `config.local.json` is the personal config, which credentials.ts already writes keys into and
 * which the code has always described as "always gitignored" - true until now only because o4c's
 * own repository happens to list `.o4c/` in its root ignore file. Any other project that adopted
 * o4c got a committable file with keys in it.
 */
export const O4C_GITIGNORE_LINES: readonly string[] = ['private/', 'config.local.json'];

const O4C_GITIGNORE_HEADER = '# Written by o4c: these hold secrets and must never be committed.';

/**
 * Makes sure `<o4cDir>/.gitignore` ignores everything in `O4C_GITIGNORE_LINES`.
 *
 * Adds only what is missing and never rewrites or reorders what is already there - the file is the
 * user's once it exists, and a project may have added its own rules. Idempotent, so it is safe to
 * call on every startup, which is what retro-fits the guarantee onto projects that trusted o4c
 * before this existed. Never throws: failing to write an ignore file must not stop a session.
 */
export async function ensureO4cGitignore(o4cDir: string): Promise<void> {
  const path = join(o4cDir, '.gitignore');
  try {
    const existing = (await readIfExists(path)) ?? '';
    const present = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
    const missing = O4C_GITIGNORE_LINES.filter((l) => !present.has(l));
    if (missing.length === 0) return;
    const body = existing.trim()
      ? `${existing.replace(/\s*$/, '')}\n${missing.join('\n')}\n`
      : `${O4C_GITIGNORE_HEADER}\n${missing.join('\n')}\n`;
    await mkdir(o4cDir, { recursive: true });
    await writeFile(path, body, 'utf-8');
  } catch {
    // An unwritable .o4c is already reported elsewhere; a missing ignore file is not worth a crash.
  }
}

/** Where this run's sessions should live: the trusted project's own pool, or the global fallback. */
export function sessionsDirFor(projectRoot: string | undefined): string {
  return projectRoot ? join(projectRoot, '.o4c', 'sessions') : defaultSessionsDir();
}

/** Where this run's logs should live: the trusted project's own stream, or the global fallback. */
export function logsDirFor(projectRoot: string | undefined): string {
  return projectRoot ? join(projectRoot, '.o4c', 'logs') : defaultLogsDir();
}

/**
 * Where a tool result too big to put in context gets spilled in full - same project-or-global shape
 * as `logsDirFor` above, since it serves the same purpose: the complete record lives on disk while
 * the model sees a bounded slice of it (see `tools/toolOutput.ts`).
 */
export function toolOutputDirFor(projectRoot: string | undefined): string {
  return projectRoot ? join(projectRoot, '.o4c', 'tool-output') : join(defaultGlobalDir(), 'tool-output');
}

/**
 * Where this project's lifetime token count lives (`usageStore.ts`). One small JSON file rather
 * than a directory: it holds the project's running prompt/completion totals plus the most recent
 * sessions' subtotals.
 *
 * Project-only, no global fallback - the same shape as `plansDirFor`, and for the same reason.
 * "What has this project cost" is the question being asked; a figure pooled across every
 * unrelated directory o4c was ever launched in would answer nothing. Undefined in an
 * untrusted/no-project run means the footer shows the session's own figures and no project total,
 * which is the honest answer rather than a misleading one.
 */
export function usageFileFor(projectRoot: string | undefined): string | undefined {
  return projectRoot ? join(projectRoot, '.o4c', 'usage.json') : undefined;
}

/**
 * Where Plan-Write mode (`modePolicy.ts`) is allowed to write plan documents - project-only, no
 * global fallback, since a plan document is inherently tied to the project it plans. Undefined in
 * an untrusted/no-project run means Plan-Write has nowhere it's allowed to write, so it behaves
 * exactly like plain Plan mode (deny) until a project exists.
 */
export function plansDirFor(projectRoot: string | undefined): string | undefined {
  return projectRoot ? join(projectRoot, '.o4c', 'plans') : undefined;
}

/**
 * Where the core-tier SQLite databases live - project-only, no global fallback, same reasoning
 * as `plansDirFor`: these index one project's own history and structure, so they are meaningless
 * without a trusted project root.
 *
 * Two separate database files live here: `history.db` (§4's `InfiniteContextStore`) and
 * `datagraph.db` (the Code Graph), each created by its own store along with its `-wal`/`-shm`
 * sidecars. **Separate files, not one**, decided 2026-10-18. The graph is derived and disposable
 * while the history is primary and irreplaceable, so "clear the index" must not be able to
 * destroy the history; and WAL permits **one writer per database**, so a bulk reindex sharing a
 * file would stall a live history append mid-turn. Cross-queries use `ATTACH`, which works
 * across files, so separating costs nothing.
 *
 * This replaced `.o4c/data/infinitecontextwindow/` - that is the **plugin** data-contract path
 * (`.o4c/data/<plugin-id>/`), which became wrong on its own terms when item 38 made this
 * machinery core-tier rather than a plugin.
 */
export function dbDirFor(projectRoot: string | undefined): string | undefined {
  return projectRoot ? join(projectRoot, '.o4c', 'db') : undefined;
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/**
 * Walks upward from `cwd` looking for a `.o4c` directory - the same "nearest ancestor" search
 * `git` does for `.git`, so running from inside a subpackage still finds the right project root.
 * Returns undefined if no trusted project exists anywhere above `cwd`.
 *
 * The walk stops at (and never matches) the user's home directory itself - `~/.o4c` is the
 * *global* config dir, not a project root, and without this exclusion every temp-directory-based
 * test (and any real project living under the home dir generally) would spuriously "find" it as
 * an ancestor the moment the global dir actually exists on a real machine.
 */
export async function findProjectRoot(cwd: string): Promise<string | undefined> {
  const home = resolve(homedir());
  let dir = resolve(cwd);
  for (;;) {
    if (isHomeDir(dir, home)) return undefined;
    if (await directoryExists(join(dir, '.o4c'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * The same search, synchronously, for the one caller that cannot await: `lifecycleLog.ts` writes
 * from `process.on('exit')`, where no promise will ever resolve, and writes its first line before
 * the trust gate - which is itself one of the places a startup can block.
 *
 * Deliberately here beside the async version rather than open-coded in the logger, so "what counts
 * as a project root" - including the home-directory exclusion above - is decided in exactly one
 * place and the two cannot drift.
 */
export function findProjectRootSync(cwd: string): string | undefined {
  const home = resolve(homedir());
  let dir = resolve(cwd);
  for (;;) {
    if (isHomeDir(dir, home)) return undefined;
    try {
      if (statSync(join(dir, '.o4c')).isDirectory()) return dir;
    } catch {
      // Not here - keep walking, exactly as directoryExists() returning false does above.
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * True when `dir` is the user's home folder (`~`, `C:\Users\<name>`). Compared without case on
 * Windows and macOS, whose file systems ignore it - `c:\users\alex` is the same folder there.
 */
export function isHomeDir(dir: string, home: string = homedir(), platform: NodeJS.Platform = process.platform): boolean {
  const norm = (p: string) => {
    const r = resolve(p).replace(/[\\/]+$/, '');
    return platform === 'win32' || platform === 'darwin' ? r.toLowerCase() : r;
  };
  return norm(dir) === norm(home);
}

/**
 * Started in the home folder: o4c will not work there (its global settings live in `~/.o4c`, and
 * a whole home folder is no one project), so it says so and asks which folder to work in instead.
 * Returns that folder - existing, or created when the user says so - or undefined when they would
 * rather quit (Enter on its own). `~` and paths relative to the home folder are understood.
 */
export async function chooseWorkDir(
  prompt: (question: string) => Promise<string> = defaultPrompt,
  home: string = homedir(),
  say: (line: string) => void = (line) => console.log(line),
): Promise<string | undefined> {
  say(
    `o4c must be started in a project folder (a repository), not in your home directory (${home}) -` +
      ' that is where o4c keeps its global settings.',
  );
  for (;;) {
    const typed = (await prompt(`Which directory do you want to work in? (a path, e.g. ${join(home, 'projects', 'my-app')}; Enter to quit)\nworkDir> `)).trim();
    if (!typed) return undefined;
    const unquoted = typed.replace(/^["']|["']$/g, '');
    const expanded = unquoted === '~' ? home : /^~[\\/]/.test(unquoted) ? join(home, unquoted.slice(2)) : unquoted;
    const dir = resolve(home, expanded);
    if (isHomeDir(dir, home)) {
      say('That is your home directory again - pick a project folder inside it, or anywhere else.');
      continue;
    }
    if (await directoryExists(dir)) return dir;
    if (await fileExists(dir)) {
      say(`${dir} is a file, not a folder.`);
      continue;
    }
    const create = (await prompt(`${dir} does not exist. Create it? (y/N) `)).trim();
    if (/^y(es)?$/i.test(create)) {
      await mkdir(dir, { recursive: true });
      return dir;
    }
  }
}

export interface TrustResult {
  trusted: boolean;
  /** Only set when trusted - the directory that owns `.o4c/` (an existing one, or `cwd` if just created). */
  projectRoot: string | undefined;
}

async function defaultPrompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/**
 * The trust gate: if `cwd` (or an ancestor) already has `.o4c/`, it's trusted - no prompt, ever
 * again, since the directory's existence is itself the trust record. Otherwise asks once. A "no"
 * answer, or no TTY to ask on (piped/non-interactive), leaves `.o4c/` uncreated: this run
 * proceeds untrusted (global-only), and the question is simply asked again next run.
 *
 * Don't read any project-level `o4c.md`/`config.json` before this resolves - an untrusted
 * directory's content is attacker-controlled text from whoever's repo this is, and folding it
 * into the system prompt unconditionally would be a real prompt-injection surface.
 */
export async function ensureTrusted(
  cwd: string,
  prompt: (question: string) => Promise<string> = defaultPrompt,
  configGlobalDir?: string,
  profileName?: string,
  home: string = homedir(),
): Promise<TrustResult> {
  const existingRoot = await findProjectRoot(cwd);
  if (existingRoot) return { trusted: true, projectRoot: existingRoot };

  // The home directory is never a project: its `.o4c/` is the global config dir, so trusting it
  // put a project's databases, checkpoints and logs in among the global files (hands-on
  // 2026-11-06, a test run started in the home folder by mistake). Not even asked, so a reflex
  // "y" cannot do it either.
  if (isHomeDir(cwd, home)) {
    console.error('o4c is running in your home folder, where its global settings live, so it is not offered as a project. Running untrusted - cd into a project folder to use one.');
    return { trusted: false, projectRoot: undefined };
  }

  if (!process.stdin.isTTY) return { trusted: false, projectRoot: undefined };

  const answer = await prompt(
    `This project hasn't been used with o4c before: ${cwd}\nDo you trust this project? (y/N) `,
  );
  if (!/^y(es)?$/i.test(answer.trim())) return { trusted: false, projectRoot: undefined };

  // Resolved before creating .o4c/ - if profileName is given but doesn't exist, fail loudly
  // rather than silently trusting the project with a typo'd/missing profile silently ignored.
  let profileBundle: Record<string, unknown> | undefined;
  if (profileName) {
    profileBundle = await loadProfile(profileName, configGlobalDir);
    if (!profileBundle) {
      throw new Error(
        `No such profile: "${profileName}" (looked for {globalDir}/profiles/${profileName}.json).`,
      );
    }
  }

  await mkdir(join(cwd, '.o4c'), { recursive: true });
  await ensureO4cGitignore(join(cwd, '.o4c'));
  // Copy-on-trust seeding: the new local config.json starts as a copy of the current global one
  // (deep-merged with profileBundle on top, if a profile was selected), so /set-*/config-*
  // local and global start identical (or global-plus-profile) for this project. configGlobalDir
  // is test-only (defaults to the real ~/.o4c otherwise) - same purpose as resolveO4cMd's own
  // optional globalDir parameter below.
  await seedLocalConfig(cwd, configGlobalDir, profileBundle);
  if (profileName) {
    await recordAppliedProfile(cwd, profileName);
  }
  return { trusted: true, projectRoot: cwd };
}

/** Every directory from `root` down to `cwd` inclusive (both equal when cwd === root). */
function dirsFromRootToCwd(root: string, cwd: string): string[] {
  const rel = relative(root, cwd);
  const dirs = [root];
  if (rel && rel !== '.' && !rel.startsWith('..')) {
    let current = root;
    for (const segment of rel.split(sep)) {
      current = join(current, segment);
      dirs.push(current);
    }
  }
  return dirs;
}

/**
 * Collects the `o4c.md` cascade - global, then project root, then any subproject directory down
 * to `cwd` - and concatenates whichever levels actually have one, broadest first. Callers fold
 * the result into the system prompt; there's no structured "override" here (this is prose, not
 * key/value config), so the instruction to the model is simply that later sections take
 * precedence over earlier ones if they conflict.
 */
export async function resolveO4cMd(
  cwd: string,
  projectRoot: string | undefined,
  globalDir: string = defaultGlobalDir(),
): Promise<string> {
  const sections: Array<{ path: string; content: string }> = [];

  const globalPath = join(globalDir, 'o4c.md');
  if ((await readIfExists(globalPath))?.trim()) sections.push({ path: globalPath, content: loadInstructionFile(globalPath) });

  // E21: the solution's instructions, between global and the project's own.
  const solutionDir = findSolutionDir(projectRoot);
  const solutionPath = solutionDir ? instructionFileIn(solutionDir) : undefined;
  if (solutionPath) {
    const content = loadInstructionFile(solutionPath);
    if (content.trim()) sections.push({ path: solutionPath, content });
  }

  // Per directory: O4C.md, else AGENTS.md, else CLAUDE.md (plan 0006 D1), with @path imports expanded.
  if (projectRoot) {
    for (const dir of dirsFromRootToCwd(projectRoot, cwd)) {
      const path = instructionFileIn(dir);
      if (!path) continue;
      const content = loadInstructionFile(path);
      if (content.trim()) sections.push({ path, content });
    }
  }

  if (sections.length === 0) return '';

  // The header names the file actually used, so /view-prompt shows where the instructions came from.
  const body = sections.map((s) => `--- ${basename(s.path)} (${s.path}) ---\n${s.content.trim()}`).join('\n\n');
  return [
    'Project context (o4c.md), broadest first - later, more specific sections take precedence',
    'if they conflict with earlier ones:',
    '',
    body,
  ].join('\n');
}
