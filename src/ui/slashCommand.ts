/**
 * Where an MCP-prompt command came from, and what it needs typed after it.
 *
 * Declared here rather than in `src/mcp/` so `src/ui` never has to import the MCP layer just to
 * describe a command row - the same reasoning that put `McpToolProvenance` next to `Tool`. This
 * file has no imports of its own and no React, so `src/mcp/promptCommands.ts` building these is
 * not a UI dependency creeping into the MCP layer, it is one module using another's data shape.
 */
export interface McpPromptRef {
  readonly serverId: string;
  /** The server-side name, verbatim - what goes on the wire. The command name is a typable slug
   * of it, which is not always the same string. */
  readonly promptName: string;
  readonly arguments: readonly { name: string; description?: string; required: boolean }[];
}

export interface CommandInfo {
  /** Canonical form, including the leading slash, e.g. '/exit'. */
  name: string;
  aliases?: string[];
  description: string;
  /** Excluded from the main "/" palette (bare or narrowed) to avoid flooding it with narrow
   * settings - still fully invocable by typing its exact name, and listed by its family's own
   * picker (`/set` for every `/set-*`, `/config` for every `/config-*`). See docs/plans/
   * 0001.FrontEndIDEChanges.plan.md item #1. */
  hidden?: boolean;
  /**
   * What Enter does to this row in a dropdown. One field rather than the old `noArgs` boolean plus
   * an implicit default, because there are three behaviours and a single list mixes all of them:
   *
   * - `run`     - execute it now. The command takes no typed argument, or opens its own picklist.
   * - `prefill` - put `/name ` in the input box for the user to finish. The command needs an
   *               argument the dropdown cannot collect. This is the default.
   * - `none`    - do nothing, and leave the dropdown open. For a bare family command like `/set`,
   *               which has no standalone action of its own: it heads its family's list so the
   *               family is discoverable, and the real choices are the rows below it.
   *
   * The dropdown reads this and acts, with no special cases of its own.
   */
  select?: 'run' | 'prefill' | 'none';
  /**
   * Set when this command is an MCP server's prompt rather than a built-in.
   *
   * Its presence is what makes a row dynamic: these are discovered at connect time, so they
   * reach the registry readers below as an `extra` argument instead of living in `COMMANDS`.
   */
  mcpPrompt?: McpPromptRef;
  /** A custom command (plan 0006 G1): a markdown file whose body expands into the input box. */
  custom?: { readonly body: string; readonly args: readonly string[]; readonly file: string };
  /** A skill (G2): running the command loads that skill and sends the rest of the line with it. */
  skill?: string;
}

// Single source of truth for the front end's own commands, used by both the "/" command palette
// and the unknown-command check in App.tsx. Once the plugin-dispatch registry
// (docs/frontend-design.md §6) exists, plugin-registered commands get merged in here rather than
// replacing this list. `/help` (below) is a static, scrollback-permanent listing of this same
// data - complementary to the live "/" palette (CommandPalette.tsx), not redundant with it: the
// palette exists only while typing and never shows descriptions for more than the currently
// narrowed set, where `/help` is meant to be read as a single reference, in full, at once.
export const COMMANDS: CommandInfo[] = [
  {
    name: '/clear',
    description: 'Clear the current session and start fresh. Asks first; the session is saved and stays resumable via /resume.',
  },
  { name: '/resume', description: 'Browse and resume one of the last 20 saved sessions.' },
  {
    name: '/screenrefresh',
    select: 'run',
    description: 'Redraw the whole screen at its current size, clearing leftovers from a resize. The conversation is kept - no LLM call.',
  },
  {
    name: '/context',
    aliases: ['/ctx'],
    description: 'Show local token-usage for this session - no LLM call.',
  },
  {
    name: '/plan',
    description: 'Make a plan with a checklist for a goal, saved in this project. Read-only while planning. Usage: /plan <goal>',
  },
  {
    name: '/ultraplan',
    description: 'Like /plan, but researches first (past tasks, the code graph, the files involved) and thinks harder. Usage: /ultraplan <goal>',
  },
  {
    name: '/session',
    description: 'Sessions in this window: this one and background ones started with /session new <task> - look in, stop one, or open a finished one here (Ctrl+X). /session help explains.',
  },
  {
    name: '/view-plan',
    select: 'run',
    description: 'Pick one of this project\'s plans from a list, then view it (summary or full, checklist last) or make it active - no LLM call.',
  },
  {
    name: '/commit',
    description: 'Commit with a generated message, shown for your approval (or edit it first). Commits what is staged, else everything. No trailer unless commitTrailer is set. Usage: /commit [hint]',
  },
  {
    name: '/copy',
    description: 'Copy the last reply to the clipboard - /copy 2 for the one before. Works over SSH in terminals that support OSC 52.',
  },
  {
    name: '/fork',
    description: 'Copy this conversation to a new session and carry on in the copy; the original stays as it was (/resume returns to it).',
  },
  {
    name: '/debug',
    description: 'o4c debugging itself: the exact last request (system prompt, messages, tools), what went into it and why, and the raw response - opened in your editor. No LLM call.',
  },
  {
    name: '/last-error',
    description: 'Show the last failed request in full and the end of crash.log - no LLM call.',
  },
  {
    name: '/stats',
    description: 'What this session, this project and this computer have used: tokens, cache share, active time, requests, tasks and tool calls - no LLM call.',
  },
  {
    name: '/tips',
    description: 'Turn the start-of-session tip on or off, or list all the tips. Usage: /tips [on|off]',
  },
  {
    name: '/doctor',
    select: 'run',
    description: 'Check what can make o4c fail - Node, config files, git, shell, grammars, databases, disk, the server and a real tool call - with a fix for each failure.',
  },
  {
    name: '/status',
    select: 'run',
    description: 'Setup and health at a glance: model, context, cache, drafting, instruction files, prompt profile, thinking, shell, MCP, checkpoints, memory, permissions - no LLM call.',
  },
  {
    name: '/all',
    select: 'run',
    description: 'Every command, hidden ones included, in one list - pick one to run it (or to fill it in when it needs an argument).',
  },
  {
    name: '/view-prompt',
    select: 'run',
    description: "Show the system prompt this session sends, section by section with token estimates, and which profile chose it (config promptProfile: default, qwen or small) - no LLM call.",
  },
  {
    name: '/view-db',
    select: 'run',
    description: "Look into this project's databases (.o4c/db): pick one, then a table, then a row to see it in full - read-only, no LLM call.",
  },
  {
    name: '/plan-reword',
    hidden: true,
    description: "Rewords a plan item - put in the input box by /view-plan's Edit items. Usage: /plan-reword <plan> <item> <text>",
  },
  {
    name: '/plan-add',
    hidden: true,
    description: "Adds a plan item - put in the input box by /view-plan's Edit items. Usage: /plan-add <plan> <after item> <text>",
  },
  {
    name: '/plans',
    // Runs on Enter rather than prefilling: it takes no argument, so there is nothing to fill in.
    select: 'run',
    description: "List this project's plans (and pick up any plan files written to .o4c/plans/) - no LLM call.",
  },
  {
    name: '/keyboard',
    // Runs on Enter rather than prefilling: its `[windows|mac|linux]` argument is optional, and
    // picking it from a list of systems plainly means "this one".
    select: 'run',
    description: 'Show input-box keybindings and notes. Defaults to this system. Usage: /keyboard [windows|mac|linux]',
  },
  {
    name: '/keyboard-windows',
    description: 'Keybindings and notes for Windows.',
    hidden: true,
    select: 'run',
  },
  {
    name: '/keyboard-mac',
    description: 'Keybindings and notes for macOS.',
    hidden: true,
    select: 'run',
  },
  {
    name: '/keyboard-linux',
    description: 'Keybindings and notes for Linux.',
    hidden: true,
    select: 'run',
  },
  {
    name: '/trace',
    select: 'run',
    description: 'Where the last turn\'s time went: each model call (prompt, cached and generated tokens, rate) and tool call as a timeline, then the split - prefill, generation, tools, compaction. No LLM call.',
  },
  {
    name: '/view-trace',
    select: 'run',
    description: 'Pick one of the recent traced turns from a list and see its timeline, as /trace shows the last one. Traces are kept two weeks, in .o4c/db/history.db.',
  },
  {
    name: '/view-log',
    description: 'Open a log in your editor: run (default - the newest run log, readable, think blocks included), full (FULLCONTEXT), lifecycle or crash. Usage: /view-log [run|full|lifecycle|crash]',
  },
  {
    name: '/edit-config',
    select: 'run',
    description: 'Open a config file (global, local or personal) in your editor; it is checked when you close the editor.',
  },
  {
    name: '/mark-incorrect',
    description: 'The last answer was wrong: rank that task down in history search and keep your reason with it (for search and /reflect). Usage: /mark-incorrect [#task] [reason]',
  },
  {
    name: '/database-backup',
    description: 'Back up every o4c database (this project\'s history and code graph, and the global memories) to a dated folder in .o4c/backups.',
  },
  {
    name: '/database-restore',
    select: 'run',
    description: 'Put a /database-backup back: pick one, it is checked, you confirm, o4c restarts with it. The databases it replaces are kept.',
  },
  {
    name: '/view-model',
    description: 'What o4c knows about the current model: its registry entry (name, comment, context, think level, sampling, price) and what was detected.',
  },
  {
    name: '/keyboard-bindings',
    description: 'Your Ctrl+letter key bindings and how to remap them in ~/.o4c/keybindings.json.',
    hidden: true,
    select: 'run',
  },
  {
    name: '/mode',
    description: 'Switch between Manual, Auto, Accept Edits, Plan, and Plan-Write mode.',
  },
  {
    name: '/think',
    description:
      'Set how much the model reasons: nothink, low, med, high, xhigh. /think <level> to set it directly, or /think <tokens> (e.g. 4000 or 4k) for an exact budget.',
    select: 'run',
  },
  {
    name: '/window',
    select: 'run',
    description:
      'Send only the recent part of the conversation: /window 40000, /window 50%, or /window off. ' +
      'Nothing is deleted - turning it off restores the full context.',
  },
  {
    name: '/worked',
    select: 'run',
    description:
      'Mark the last task as having worked, so history search ranks it higher: /worked, /worked no, ' +
      '/worked clear, or /worked #412 for a specific task.',
  },
  {
    name: '/datagraph',
    select: 'run',
    description:
      'Show or hide the Code Graph from the model: pick on or off from the list, or type /datagraph on or /datagraph off. ' +
      'Off uses grep, glob and read only; indexing keeps running either way.',
  },
  {
    name: '/colorview',
    // Runs on Enter: it takes no argument, it just prints the chart.
    select: 'run',
    description: 'Show every color the UI can draw with - one per line, each line in its own color.',
  },
  {
    name: '/help',
    description:
      'List every command with a one-line description. Use /help-<command> for more detail on one, e.g. /help-mode.',
  },
  { name: '/exit', aliases: ['/quit'], description: 'End the session.' },
  { name: '/set', select: 'none', description: 'Browse and run a /set-* setting command.' },
  {
    name: '/set-sessionname',
    description: 'Rename the current session (shown in /resume). Usage: /set-sessionname <name>',
    hidden: true,
  },
  // The name given to the AI, shown on the startup screen above the version (global config).
  {
    name: '/set-AIName',
    description: 'Name your AI - shown above the version when o4c starts, in every project. Usage: /set-AIName <name>; /set-AIName clear removes it.',
    hidden: true,
  },
  // Same local/global naming convention as /config-highlightcolor below (bare = project-shared,
  // -local- explicit alias for the same tier, -global- = per-machine) - front-end plan item #9.
  {
    name: '/set-sessionsToSave',
    description:
      'How many sessions /resume keeps before pruning the oldest (project-shared, .o4c/config.json). Usage: /set-sessionsToSave <n>',
    hidden: true,
  },
  {
    name: '/set-local-sessionsToSave',
    description: 'Same as /set-sessionsToSave - explicit alias for the same project-shared tier.',
    hidden: true,
  },
  {
    name: '/set-global-sessionsToSave',
    description: "Set how many sessions /resume keeps for this machine's global default (~/.o4c/config.json).",
    hidden: true,
  },
  // How many model requests one turn may make before o4c asks Continue / Summarize / Stop.
  {
    name: '/set-steplimit',
    description: 'Steps (model requests) per turn before o4c asks to continue, for this project; 0 = no limit, default 25. Usage: /set-steplimit <n>',
    hidden: true,
    select: 'run',
  },
  {
    name: '/set-local-steplimit',
    description: 'Same as /set-steplimit - explicit alias for the same project-shared tier.',
    hidden: true,
    select: 'run',
  },
  {
    name: '/set-global-steplimit',
    description: "Steps per turn before o4c asks to continue, as this machine's default for every project; 0 = no limit.",
    hidden: true,
    select: 'run',
  },
  // How much of a saved session the screen shows after a reload or /resume - a picklist (compact /
  // full / default), same local/global naming convention as the trio above.
  {
    name: '/set-sessionview',
    description:
      'Pick compact or full session view for this project, or copy the global choice.',
    hidden: true,
    select: 'run',
  },
  {
    name: '/set-local-sessionview',
    description: 'Same as /set-sessionview - explicit alias for the same project-shared tier.',
    hidden: true,
    select: 'run',
  },
  {
    name: '/set-global-sessionview',
    description: "Pick compact or full session view as this machine's global default.",
    hidden: true,
    select: 'run',
  },
  // The thinking level new sessions start at - a picklist, same local/global naming convention
  // as the two families above. Distinct from /think, which changes the running session and leaves
  // these alone.
  {
    name: '/set-think',
    description: "Pick the thinking level new sessions start at for this project (doesn't change this one).",
    hidden: true,
    select: 'run',
  },
  {
    name: '/set-local-think',
    description: 'Same as /set-think - explicit alias for the same project-shared tier.',
    hidden: true,
    select: 'run',
  },
  {
    name: '/set-global-think',
    description: "Pick the thinking level new sessions start at on this machine (doesn't change this one).",
    hidden: true,
    select: 'run',
  },
  // How much past context each request carries - NextUp item 23. Takes effect at once and is saved,
  // unlike /set-think, because it governs what the very next request sends. `run` on select: picked
  // from the /set list with no argument it lists the four types, which is the help a first-time
  // user needs; typing a type after a space submits as usual.
  {
    name: '/set-contextwindowtype',
    description:
      'Choose what each request carries: none, floating, pointer or curated (project-shared). ' +
      'Usage: /set-contextwindowtype <type> [budget], or no argument to see them all.',
    hidden: true,
    select: 'run',
  },
  {
    name: '/set-local-contextwindowtype',
    description: 'Same as /set-contextwindowtype - explicit alias for the same project-shared tier.',
    hidden: true,
    select: 'run',
  },
  {
    name: '/set-global-contextwindowtype',
    description: "Choose the context window type as this machine's global default (~/.o4c/config.json).",
    hidden: true,
    select: 'run',
  },
  {
    name: '/config',
    select: 'none',
    description: 'Browse and run a /config-* plugin setting command.',
  },
  // First real /config-* entries (the plugin-config foundation from #6 is otherwise still
  // unused) - the "/" palette highlight color, per o4c-agent-design.md §1.7's naming convention
  // (bare = project-shared, -local- explicit alias for the same tier, -global- = per-machine).
  // Hidden like /set-sessionname above - discoverable via /config's own picker, not the bare "/"
  // listing.
  {
    name: '/config-highlightcolor',
    description:
      'Set the "/" command palette highlight color (project-shared, .o4c/config.json). Usage: /config-highlightcolor <color>',
    hidden: true,
  },
  {
    name: '/config-local-highlightcolor',
    description: 'Same as /config-highlightcolor - explicit alias for the same project-shared tier.',
    hidden: true,
  },
  {
    name: '/config-global-highlightcolor',
    description: "Set the palette highlight color for this machine's global default (~/.o4c/config.json).",
    hidden: true,
  },
  {
    name: '/config-autosuggest',
    description: 'After each turn, show a guess at your next message in the input box; right-arrow takes it. Off by default - one small extra request per turn. Usage: /config-autosuggest on|off',
    hidden: true,
  },
  {
    name: '/config-local-autosuggest',
    description: 'Same as /config-autosuggest - explicit alias for the same project-shared tier.',
    hidden: true,
  },
  {
    name: '/config-global-autosuggest',
    description: "Autosuggest on or off as this machine's default (~/.o4c/config.json). Usage: /config-global-autosuggest on|off",
    hidden: true,
  },
  // Heads the MCP family. Runs on Enter rather than only opening its list, because it has a real
  // action of its own - listing every configured server and what state it is in - and that
  // listing is the whole answer when no server offers prompts, which is the default.
  {
    name: '/set-mouse',
    hidden: true,
    select: 'run',
    description: 'Click in the input box to place the cursor - off by default, because while on the wheel no longer scrolls back and selecting text needs Shift+drag.',
  },
  {
    name: '/set-notify',
    hidden: true,
    select: 'run',
    description: 'How o4c gets your attention when a long turn ends or an approval waits: bell, OS toast, both or off - saved to config.',
  },
  {
    name: '/set-shell',
    // Hidden like the other /set-* commands: reached through the /set family dropdown.
    hidden: true,
    select: 'run',
    description: 'Choose the shell run_shell uses: auto, cmd, pwsh (PowerShell 7), powershell (5.1), bash or sh - saved to config.',
  },
  {
    name: '/memory',
    select: 'run',
    description: 'What o4c remembers across sessions (rules, facts, lessons; project or global): pick one to edit or delete - no LLM call.',
  },
  {
    name: '/config-contextwindow-modelinitiatedsearches',
    hidden: true,
    description: 'Whether the model may search past tasks on its own (search_history): on, off, or auto (only with the pointer and curated context window types - the default).',
  },
  {
    name: '/config-editor',
    // Hidden like the other /config-* commands: reached through the /config family dropdown.
    hidden: true,
    description: 'Choose the editor o4c opens (Ctrl+G, /view-log, /edit-config). Usage: /config-editor <command>|default',
  },
  {
    name: '/config-model',
    hidden: true,
    description: 'Set the current model\'s registry entry (~/.o4c/models.json). Usage: /config-model name="..." comment="..." context=<tokens> think=<level> price_in=<$/1M> price_out=<$/1M>',
  },
  {
    name: '/review',
    description: "Have the model review this session's changes (read-only): bugs, missing tests, callers left behind. Optional focus. Usage: /review [focus]",
  },
  {
    name: '/compact',
    description: 'Summarize the older part of the conversation now. Optional: what to keep in detail. Usage: /compact [focus]',
  },
  {
    name: '/reflect',
    select: 'run',
    description: 'Ask the model (one call) which lessons from the recent finished tasks are worth remembering; you pick which to save.',
  },
  {
    name: '/memory-edit',
    hidden: true,
    description: 'Changes a memory - put in the input box by /memory. Usage: /memory-edit <project|global>:<id> <text>',
  },
  {
    name: '/init',
    select: 'run',
    description: "Draft an O4C.md from the project's own files (languages, build and test commands, layout), show it, and write it if you say yes - no LLM call.",
  },
  {
    name: '/btw',
    description: 'Ask a side question about the conversation; the question and answer stay out of it. Usage: /btw <question>',
  },
  {
    name: '/queue',
    select: 'run',
    description: 'Messages waiting to run after the current turn (Ctrl+Q adds one): edit one back into the input box, or drop it.',
  },
  {
    name: '/view-permissions',
    select: 'run',
    description: 'Show the permission rules in force (allow / ask / deny) and which config scope each comes from - no LLM call.',
  },
  {
    name: '/set-autoallowreadonly',
    hidden: true,
    description: 'Let read-only shell commands (git status, ls, dir, cat ...) run without asking. Usage: /set-autoallowreadonly on|off',
  },
  {
    name: '/set-pinnedcommands',
    hidden: true,
    select: 'run',
    description: 'Choose hidden commands to show in the bare / list too (toggle one at a time; Esc when done).',
  },
  {
    name: '/version',
    select: 'run',
    description: 'Which o4c version this is, how it was installed (npm or the standalone exe), and the Node and OS it runs on.',
  },
  {
    name: '/update',
    description: 'Is there a newer o4c? Asks npm and GitHub (only when you run this - never on its own) and says how to update. Installs nothing.',
  },
  {
    name: '/setup',
    description: 'Set up the model o4c uses: finds local servers (llama.cpp, Ollama, LM Studio), asks for a key if needed, checks one real tool call, saves it. Runs by itself on first start.',
  },
  {
    name: '/endpoint',
    description: 'Which model service o4c runs on: local, Anthropic, or an endpoint you added. Switching restarts o4c. Usage: /endpoint [name]',
  },
  {
    name: '/models',
    description: "The models of the endpoint o4c is on (GitHub Copilot lists your plan's, with context sizes): pick one, it is checked with one real tool call, saved, and o4c restarts on it.",
  },
  {
    name: '/endpoint-add',
    description: 'Add a model service: a local AI server (as many as you have), Amazon Bedrock, OpenAI, OpenRouter, GitHub Copilot, or any OpenAI-compatible URL. Asks where, the key and model, checks one real tool call, saves it.',
  },
  {
    name: '/endpoint-close',
    description: "Unload the model of a local endpoint to free its server's memory; the endpoint stays saved and the model loads again on its next request (llama.cpp router servers). Usage: /endpoint-close [name]",
  },
  {
    name: '/goal',
    description: 'Set a goal o4c keeps working toward until it is verified (goalVerifyCommand, or the model replying GOAL MET) or a turn budget is spent. Usage: /goal [budget N] <goal> | /goal | /goal off',
  },
  {
    name: '/hooks',
    description: 'The hooks configured in config.json (PreToolUse, PostToolUse, UserPromptSubmit, Stop, SessionStart, PreCompact, Notification) and any problems with them.',
  },
  {
    name: '/set-blockgap',
    hidden: true,
    select: 'run',
    description: 'Blank rows between blocks in the conversation: 0, 1 (default) or 2.',
  },
  {
    name: '/settings',
    select: 'run',
    description: 'Every setting in one list - its current value and the scope it comes from; pick one to change it.',
  },
  {
    name: '/undo',
    select: 'run',
    description: "Put the project's files back as they were before the last turn changed them (a shadow git copy in .o4c/checkpoints - your .git is untouched). The undone state is kept as a restore point.",
  },
  {
    name: '/rewind',
    select: 'run',
    description: 'Pick a turn from a list and go back to before it: the files, the conversation, or both.',
  },
  {
    name: '/diff',
    select: 'run',
    description: "Show what changed in the project's files since this session's first checkpoint - no LLM call.",
  },
  {
    name: '/bg',
    select: 'run',
    description: 'List background jobs started with run_shell background:true - id, state, command - no LLM call.',
  },
  {
    name: '/kill',
    description: 'Stop a background job and everything it started. Usage: /kill <id> (see /bg).',
  },
  {
    name: '/mcp',
    select: 'run',
    description:
      'Show configured MCP servers and their state. A server granted slashCommands also adds its prompts as /mcp-<server>-<prompt>.',
  },
];

/** Every registered `/set-*` command, in the order they'd appear in `/set`'s own picker -
 * includes hidden ones, since that picker is exactly how a hidden `/set-*` command gets found. */
export function setCommands(): CommandInfo[] {
  return COMMANDS.filter((c) => c.name.startsWith('/set-'));
}

/**
 * The bare command names that head a family of `<name>-*` commands. Typing one of these opens that
 * family's dropdown; everything else is an ordinary command the generic palette answers for.
 */
export const COMMAND_FAMILIES = ['/keyboard', '/set', '/config', '/mcp'] as const;

/**
 * A family's rows: the bare command first, then its `-` variants, in registry order.
 *
 * The bare command is deliberately one of the rows rather than "what you get by not opening the
 * list" - it makes the family's own default visible and selectable in the same place as the
 * alternatives. Where it has no action of its own (`/set`, `/config`) it is marked `select: 'none'`
 * and simply heads the list.
 */
export function commandFamily(bare: string, extra: readonly CommandInfo[] = []): CommandInfo[] {
  return [...COMMANDS, ...extra].filter((c) => c.name === bare || c.name.startsWith(`${bare}-`));
}

/** The family `input` is composing, if any - the longest bare name it starts with, so `/config`
 * wins over a hypothetical `/con`. Returns undefined for ordinary commands. */
export function familyFor(input: string): string | undefined {
  const typed = input.toLowerCase();
  return [...COMMAND_FAMILIES].sort((a, b) => b.length - a.length).find((bare) => typed.startsWith(bare));
}

/** Backwards-compatible alias for `commandFamily('/keyboard')`. */
export function keyboardCommands(): CommandInfo[] {
  return commandFamily('/keyboard');
}

/** Every registered `/config-*` command, in the order they'd appear in `/config`'s own picker -
 * the plugin-config counterpart to `setCommands()` above, same shape. */
export function configCommands(): CommandInfo[] {
  return COMMANDS.filter((c) => c.name.startsWith('/config-'));
}

export const KNOWN_COMMANDS = COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])]);

/**
 * Every command name and alias that exists right now, built-ins plus whatever was registered
 * dynamically.
 *
 * A function rather than a second constant because the dynamic half arrives after module load -
 * an MCP server is still connecting while the first frame renders. `KNOWN_COMMANDS` remains the
 * built-in list, and is what `buildPromptCommands` checks against so no server can register a
 * name that already means something.
 */
export function knownCommandNames(extra: readonly CommandInfo[] = []): string[] {
  return [...KNOWN_COMMANDS, ...extra.flatMap((c) => [c.name, ...(c.aliases ?? [])])];
}

/**
 * Whether `input` looks like an attempted slash command, as opposed to ordinary text that
 * happens to start with `/` (e.g. a pasted Unix path). A command's first word has no further
 * `/` in it: `/clear` is a command attempt, `/Users/x/file.md` is not.
 */
export function looksLikeSlashCommand(input: string): boolean {
  if (!input.startsWith('/')) return false;
  const firstWord = input.split(/\s/, 1)[0];
  return !firstWord.slice(1).includes('/');
}

/** The `/word` portion of a slash-command attempt (no arguments). */
export function commandName(input: string): string {
  return input.split(/\s/, 1)[0];
}

/**
 * Whether `value` is still being composed as a command name - starts with `/`, no space typed
 * yet (once a space appears the user has moved on to arguments, not the command itself), and
 * isn't a pasted-path false positive. Used to decide whether the live command palette should
 * be showing at all.
 */
export function isComposingCommand(value: string): boolean {
  return looksLikeSlashCommand(value) && !value.includes(' ');
}

/** The commands whose argument is an endpoint name, and so get the endpoint dropdown. */
export const ENDPOINT_ARG_COMMANDS = ['/endpoint', '/endpoint-close'] as const;
export type EndpointArgCommand = (typeof ENDPOINT_ARG_COMMANDS)[number];

/**
 * The dropdown under the input while an endpoint name is being typed: `/endpoint ` or
 * `/endpoint-close ` followed by nothing or the start of a name. Returns the command and the
 * typed prefix, or undefined when the input is anything else (no space yet - that is the command
 * palette's turn - a second word, or another command).
 */
export function endpointArgTyped(value: string): { command: EndpointArgCommand; prefix: string } | undefined {
  const m = /^(\/[a-z-]+) (\S*)$/i.exec(value);
  if (!m) return undefined;
  const command = ENDPOINT_ARG_COMMANDS.find((c) => c === m[1].toLowerCase());
  return command ? { command, prefix: m[2] } : undefined;
}

/** The names that start with `prefix` (case-insensitive), in the order given. */
export function matchEndpointNames<T extends { name: string }>(choices: readonly T[], prefix: string): T[] {
  const p = prefix.toLowerCase();
  return choices.filter((c) => c.name.toLowerCase().startsWith(p));
}

/**
 * Commands (matched by canonical name or any alias) whose name starts with `prefix`,
 * case-insensitively, sorted alphabetically ascending by canonical name - the live-filtered list
 * behind the "/" command palette. An empty or bare "/" prefix matches (and lists) everything
 * *non-hidden* - a `hidden` command never appears here, in a narrowed search or not, by design
 * (see `CommandInfo.hidden`'s doc comment): it's still directly invocable by its exact name, and
 * discoverable via its own family's picker instead.
 */
/** Hidden commands the user pinned into the bare palette (plan 0006 E1, config `pinnedCommands`). */
let pinned = new Set<string>();
export function setPinnedCommands(names: unknown): void {
  pinned = new Set(Array.isArray(names) ? names.filter((n): n is string => typeof n === 'string') : []);
}
export function pinnedCommands(): string[] {
  return [...pinned];
}

export function matchCommands(prefix: string, extra: readonly CommandInfo[] = []): CommandInfo[] {
  const needle = prefix.toLowerCase();
  return [...COMMANDS, ...extra].filter(
    (c) =>
      (!c.hidden || pinned.has(c.name)) && [c.name, ...(c.aliases ?? [])].some((name) => name.toLowerCase().startsWith(needle)),
  ).sort((a, b) => a.name.localeCompare(b.name));
}

/** Every command, hidden ones included, alphabetically - `/all` (E1). */
export function allCommands(extra: readonly CommandInfo[] = []): CommandInfo[] {
  return [...COMMANDS, ...extra].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Resolves `/help-<rest>`'s target - `rest` is the command name being asked about with its
 * leading slash stripped (e.g. "mode" for `/help-mode`, "set-sessionname" for
 * `/help-set-sessionname`) - matched by canonical name or alias. Deliberately not restricted to
 * non-hidden commands: `/help-<name>` is a direct, exact-name lookup (like running the command
 * itself), not a browseable listing, so a hidden command's own help is still reachable this way,
 * matching how it's still directly invocable by typing its exact name.
 */
export function commandForHelpTarget(rest: string, extra: readonly CommandInfo[] = []): CommandInfo | undefined {
  const target = `/${rest}`;
  return [...COMMANDS, ...extra].find((c) => c.name === target || c.aliases?.includes(target));
}

export type ParsedPromptArguments =
  | { readonly ok: true; readonly args: Record<string, string> }
  | { readonly ok: false; readonly error: string };

/**
 * Parses what the user typed after `/mcp-<server>-<prompt>` into prompt arguments.
 *
 * Two forms, because one rule would be worse than two:
 *
 * - `key=value key=value` - the general case, and the only way to give several arguments.
 * - the whole remainder, verbatim, **when the prompt takes exactly one argument and no `=`
 *   appears**. `/mcp-x-review src/ui/App.tsx` is what a person types, and it is also the only
 *   form that can carry a value containing spaces, since there is no quoting here.
 *
 * Unknown keys and missing required arguments are refused by name rather than passed through:
 * a typo'd key would otherwise reach the server as a silently absent argument, and the prompt
 * would expand wrong rather than not at all.
 */
export function parsePromptArguments(ref: McpPromptRef, rest: string): ParsedPromptArguments {
  const declared = ref.arguments;
  const text = rest.trim();
  const args: Record<string, string> = {};

  // Checked before parsing, not after: a prompt with no arguments at all has nothing for the
  // `key=value` branch to match against, so it would otherwise fail with a usage line listing
  // nothing.
  if (text && declared.length === 0) {
    return { ok: false, error: `This prompt takes no arguments, so "${text}" was not used. Run it on its own.` };
  }

  if (text) {
    if (declared.length === 1 && !text.includes('=')) {
      args[declared[0].name] = text;
    } else {
      for (const pair of text.split(/\s+/)) {
        const eq = pair.indexOf('=');
        if (eq <= 0) {
          return {
            ok: false,
            error:
              declared.length === 1
                ? `Could not read "${pair}" as an argument. Give one value on its own, or ${declared[0].name}=<value>.`
                : `Could not read "${pair}" as an argument. This prompt takes ${declared
                    .map((a) => `${a.name}=<value>`)
                    .join(' ')}.`,
          };
        }
        const key = pair.slice(0, eq);
        if (!declared.some((a) => a.name === key)) {
          return {
            ok: false,
            error: `This prompt has no argument "${key}". It takes: ${
              declared.map((a) => a.name).join(', ') || 'no arguments'
            }.`,
          };
        }
        args[key] = pair.slice(eq + 1);
      }
    }
  }

  const missing = declared.filter((a) => a.required && !(a.name in args)).map((a) => a.name);
  if (missing.length > 0) {
    return {
      ok: false,
      error: `This prompt needs ${missing.length === 1 ? 'an argument' : 'arguments'}: ${missing.join(', ')}.`,
    };
  }
  return { ok: true, args };
}
