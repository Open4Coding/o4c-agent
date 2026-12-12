import { packageVersion } from '../packageRoot.js';
import { isSingleExecutable } from '../sea.js';
import { DEFAULT_AI_NAME } from '../session/aiName.js';

/**
 * The startup splash header - an "O4C" ASCII word-mark plus a snapshot of what this session is
 * actually running against (location, provider/model, starting mode). Rendered once into the
 * conversation's permanent scrollback, via the same `Line`/`TextBlock` system every other message
 * uses (see App.tsx's initial banner) - a snapshot of startup state, not a second copy of the
 * always-live "Mode: X" line already shown above the input box.
 *
 * Hand-rolled 5x5 block glyphs rather than a figlet-style dependency, matching this project's
 * established zero-extra-dependency footprint (see /keyboard's own hand-rolled table for
 * the same reasoning). 19 columns wide including gaps - safe even on a narrow terminal.
 */
const WORD_MARK = [
  '█████  █   █  █████',
  '█   █  █   █  █    ',
  '█   █  █████  █    ',
  '█   █      █  █    ',
  '█████      █  █████',
].join('\n');

export interface SplashInfo {
  /** `projectRoot` if trusted, otherwise the raw cwd - whichever this session is actually
   * operating in. Resolved by the caller (App.tsx already has `projectRoot` as a prop); this
   * module stays a pure string-formatter, no `process` access of its own. */
  location: string;
  provider: string;
  model: string;
  /** Only shown for the local provider - Anthropic's `baseUrl` is just its own fixed API
   * endpoint, not something a user configured or would recognize as meaningful here. */
  baseUrl?: string;
  modeLabel: string;
  /** o4c's own version, drawn to the right of the word-mark's bottom row. */
  version?: string;
  /** The name given to the AI (/set-AIName), drawn one row above the version as "My name is ...".
   * Undefined = none set: the default, Glitch, plus how to rename it. */
  aiName?: string;
}

export function buildSplashText(info: SplashInfo): string {
  const providerLine = info.baseUrl
    ? `${info.provider} · ${info.model} · ${info.baseUrl}`
    : `${info.provider} · ${info.model}`;

  // The version sits on the word-mark's baseline, like a label set beside a logo.
  const rows = WORD_MARK.split('\n');
  // The AI's name sits on the row above it. Every word-mark row is the same width, so both labels
  // start in the same column.
  rows[rows.length - 2] += info.aiName
    ? `  My name is ${info.aiName}`
    : `  My name is ${DEFAULT_AI_NAME} (/set-AIName to rename)`;
  if (info.version) rows[rows.length - 1] += `  v${info.version}`;
  return [rows.join('\n'), '', info.location, providerLine, `Mode: ${info.modeLabel}`].join('\n');
}

/** `/version`'s answer: o4c's version, how it was installed, and the Node and OS under it. */
export function versionReport(
  version = packageVersion(),
  exe = isSingleExecutable(),
  node = process.version,
  os = `${process.platform} ${process.arch}`,
): string {
  return [
    `o4c ${version} - ${exe ? 'standalone exe' : 'npm install'}`,
    `Node ${node} · ${os}`,
    'Newer one out? /update checks npm and GitHub.',
  ].join('\n');
}
