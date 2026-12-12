/**
 * The AI's name: a name you give your assistant, shown on the startup screen above the version,
 * next to the O4C word-mark, as "My name is <name>". Set with `/set-AIName <name>`; `/set-AIName clear`
 * goes back to the default, Glitch.
 * Stored as `aiName` in the global config (~/.o4c/config.json), so it is the same in every project;
 * a project config that sets its own `aiName` wins there, like every other key.
 */
export const AI_NAME_KEY = 'aiName';
/** The name until you set one. */
export const DEFAULT_AI_NAME = 'Glitch';
export const AI_NAME_MAX = 24;

/** The word that removes the name instead of setting it. */
export const AI_NAME_CLEAR = 'clear';

/** A config value as a name to show, or undefined when it is missing or not a usable name. */
export function aiNameIn(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const r = parseAiName(value);
  return r.ok ? r.name : undefined;
}

/** A typed name: trimmed, 1-24 characters, one line, no control characters. */
export function parseAiName(raw: string): { ok: true; name: string } | { ok: false; reason: string } {
  const name = raw.trim().replace(/\s+/g, ' ');
  if (!name) return { ok: false, reason: 'The name is empty.' };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(name)) return { ok: false, reason: 'The name has a control character in it.' };
  if ([...name].length > AI_NAME_MAX) return { ok: false, reason: `The name is longer than ${AI_NAME_MAX} characters.` };
  return { ok: true, name };
}
