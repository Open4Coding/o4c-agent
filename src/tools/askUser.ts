import type { Tool } from './types.js';

/**
 * `ask_user` (plan 0006 C7): one question to the user, when the model genuinely cannot go on
 * without an answer - which of two designs, a name, a credential it must not guess. Optional
 * choices become a dropdown; a free-text answer is always possible.
 *
 * The tool knows nothing about the screen: the TUI registers a handler. With none (one-shot, eval,
 * scripts) the model is told nobody can answer, so it decides and says what it assumed rather
 * than stopping.
 */
/** `fromO4c`: o4c's own command is asking (/setup, /endpoint-add), so the question is not labelled as the model's. */
export type AskUserHandler = (
  question: string,
  options: string[],
  signal?: AbortSignal,
  fromO4c?: boolean,
  field?: AskField,
) => Promise<string | undefined>;

/**
 * What a typed answer is, for o4c's own questions: the input box prompts `<label>>` instead of a
 * bare `answer>`, with `hint` dimmed in the empty box - an example, or what Enter alone does.
 * The standard for every command that asks (o4c-agent CLAUDE.md): a camelCase label naming the
 * value (`gheWebsite`, `apiKey`, `modelId`) and a hint, so nobody has to guess what goes there.
 */
export interface AskField {
  readonly label: string;
  readonly hint?: string;
}

let handler: AskUserHandler | undefined;

export function setAskUserHandler(next: AskUserHandler | undefined): void {
  handler = next;
}

/** The dialog itself, for other askers (MCP elicitation, G7); undefined when nobody can answer. */
export function askUserHandler(): AskUserHandler | undefined {
  return handler;
}

/** The model's label and hint as an `AskField`: a label that is not one short word becomes
 * `reply`, so the prompt is always a clean `name>`. */
export function askField(label: unknown, hint: unknown): AskField {
  const name = typeof label === 'string' ? label.trim().replace(/[\s>:]+/g, '') : '';
  const text = typeof hint === 'string' ? hint.trim().split('\n')[0]! : '';
  return {
    label: /^[A-Za-z][\w-]{0,31}$/.test(name) ? name : 'reply',
    hint: text || 'type your reply to the question above',
  };
}

export const askUserTool: Tool = {
  name: 'ask_user',
  description:
    'Ask the user one question you cannot answer yourself (a choice between designs, a missing value) - not to confirm work you can do. Optional "options" are offered as choices; the user may also type an answer.',
  inputSchema: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'One clear question.' },
      options: { type: 'array', items: { type: 'string' }, description: 'Short answers to choose from.' },
      label: { type: 'string', description: 'camelCase name of the value, shown as the prompt (e.g. portNumber).' },
      hint: { type: 'string', description: 'Example answer, or what Enter alone means.' },
    },
    required: ['question'],
  },
  async execute(input, context) {
    const question = String(input.question ?? '').trim();
    if (!question) return 'Error: ask_user needs a "question".';
    const options = Array.isArray(input.options) ? input.options.map(String).filter((o) => o.trim()).slice(0, 9) : [];
    if (!handler) {
      return 'No user is available to answer (this is a non-interactive run). Decide yourself, and say in your final answer what you assumed.';
    }
    // The prompt names what is wanted (`databaseName>`), never a bare `answer>` (CLAUDE.md).
    const answer = await handler(question, options, context?.signal, false, askField(input.label, input.hint));
    if (answer === undefined || !answer.trim()) return 'The user did not answer. Decide yourself, and say what you assumed.';
    return `The user answered: ${answer.trim()}`;
  },
};
