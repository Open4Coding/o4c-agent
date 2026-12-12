# Interactive REPL

`o4c` can run as a one-shot command or as an interactive, multi-turn session.

- `o4c "some prompt"` — runs once, prints the answer, exits. Each invocation starts with no
  memory of any previous one.
- `o4c` (no prompt argument) — starts an interactive session. Conversation history persists
  across turns until you exit, so follow-up questions and multi-step tasks work naturally.

Start o4c in a project folder (a repository). It will not work in your home directory (`~`,
`C:\Users\<name>`), where it keeps its global settings: started there, it says so and asks
`Which directory do you want to work in?` - type a path (`~/projects/my-app` works; a missing folder
can be created), or press Enter to quit. A one-shot `o4c "prompt"` in the home directory just stops
with that message.

## The footer

The three lines under the input box:

1. The mode, the key hints, how full the context window is, and the session's active time.
2. `view` and `Think` settings, then tokens: `all` for this machine, `t-tks` for this project, `s-tks` for this session
   (sent↑/received↓ and the server's speed), and how much of the prompt the server had cached.
3. The model, the git branch (`*` = uncommitted changes) and the directory, then where the turn's
   time went: `prefill 4.2s · think 38.0s · answer 6.1s`, live while a turn runs and the last
   turn's afterwards. Prefill is the server reading the prompt (its own figure; before it reports
   one, the wait for the first token). Think and answer are timed by o4c from the stream, because
   the server reports them as one figure. A turn with tool calls sums all its requests. While o4c is working
   in the background, a `bg:` part is added at the end of this line: `indexing code 1,200/11,509`
   (the code graph is building or refreshing its index, files done out of the total; `code_graph` answers may be incomplete until it
   finishes), `checkpoint prep` (the first-time setup for `/undo`, which keeps the first edit
   fast), and `N job(s)` (background shell jobs, see `/bg`). No `bg:` means nothing is running.

When you start o4c in a project, the transcript also says when the code graph's first scan
starts (`[code graph] running in background, indexing files (bg)`) and when it is done
(`[code graph] completed scan, scanned 15,902 files (00:11:12)`: files gone through, and how long
the scan took). The reload after each turn rescans too, but quietly - only `bg:` shows it.

## REPL commands

- Type a message and press Enter to send it. Up/down arrow recalls previously submitted
  messages (per-session only, not persisted across restarts). The input has no concept of
  "current line" separate from the rest of what you've typed - it's one buffer, even across
  multiple lines (e.g. from Ctrl+Enter). So left/right arrow, and Ctrl+A / Ctrl+E, move by a
  single character or to the absolute start/end of the *entire* prompt, not just the line the
  cursor happens to be on - and Ctrl+U clears everything you've typed, all lines at once, not
  just one of them. Standard readline/bash conventions, used instead of Home/End/Ctrl+Backspace
  since terminals send those as raw escape sequences Ink's input handling doesn't parse into
  dedicated keys.
- You can keep typing while a turn is still in progress. Submitting while busy queues the
  message instead of running it immediately - each one is shown as "Queued #1: ...",
  "Queued #2: ...", and so on. They run automatically, one at a time in the order you sent
  them, as each turn finishes - submitting more than one while busy keeps all of them.
- Type `/` on its own to open the command palette: a live, searchable list of every command,
  always current because it is generated from the same registry the commands themselves use
  (`src/ui/slashCommand.ts`). That palette, not this page, is the authoritative list.
- `/help` lists every command with a one-line description; `/help-<command>` explains one in
  detail (e.g. `/help-mode`).
- `/clear` — clear the current session and start fresh; it stays resumable via `/resume`.
- `/resume` — browse and resume one of the last saved sessions.
- `/context` — local token usage for this session, with no LLM call.
- `/plan <goal>`, `/ultraplan <goal>` — make a plan with a checklist; `/plans` lists them,
  `/view-plan` views, edits, activates or exports one. See [plans.md](plans.md).
- `/view-db` - looks into the project's own databases (`.o4c/db/`): pick a database, then a table
  (with its row count and columns), then a row to see it in full, or "Schema" for how the table was
  made. Newest rows first, read-only, no model call.
- `/mode` — switch between Manual, Auto, Accept Edits, Plan and Ultra-Plan.
- `/think` — reasoning depth: nothink, low, med, high, xhigh.
- `/keyboard` — keybindings for this OS; `/keyboard-windows|-mac|-linux` for another one.
- `/set` and `/config` — browse the `/set-*` and `/config-*` settings commands. Each setting
  exists in three tiers: bare (= this project), `-local-` (the same project tier, named
  explicitly) and `-global-` (this machine). Current settings: session name, how many sessions
  `/resume` keeps, compact vs full session view, the thinking level new sessions start at, and
  the palette highlight color.
- `/exit` or `/quit` — ends the session.
- Ctrl+D (EOF on stdin) also ends the session cleanly.

`/debug` no longer exists. It was shelved and then removed outright on 2026-09-11 (it had an
unresolved lockup when returning from its view); if raw conversation data is ever needed again,
the plan is an external-editor view rather than an in-TUI one.

## Running from a terminal

After the normal setup (`npm install`, `npm run build`, `npm link` — see the main README):

```
o4c
```

From source without building first:

```
npm run dev
```

With a specific provider, same flags as one-shot mode (e.g. the free self-hosted local server):

```
o4c -p local
```

## Running from VS Code

The simplest way is the integrated terminal — it's a real shell, so nothing about the harness
changes:

1. Open this project folder **directly** in VS Code (**File > Open Folder...** ->
   `o4c-agent`, not a parent folder — see Troubleshooting below for why this matters).
2. Open the integrated terminal (`` Ctrl+` ``, or **View > Terminal**).
3. Run `o4c` (or `npm run dev`, or `node dist/cli.js`) exactly as you would anywhere else.

If you're developing the harness itself and want to step through the TypeScript source with
breakpoints instead of just running it, use the debug configuration already checked into this
repo at `.vscode/launch.json`:

```json
{
  "version": "0.2.0",
  "configurations": [
    {
      "type": "node",
      "request": "launch",
      "name": "o4c REPL (debug)",
      "runtimeExecutable": "npx",
      "runtimeArgs": ["tsx", "src/cli.ts"],
      "console": "integratedTerminal",
      "cwd": "${workspaceFolder}"
    }
  ]
}
```

**Run and Debug** (`Ctrl+Shift+D`) > **o4c REPL (debug)** > **Start Debugging** (`F5`). No
prompt argument is passed, so it starts the interactive REPL with breakpoints active. Add
`"args": ["-p", "local"]` (or any other flags) to the configuration to change how it launches.

## Troubleshooting

- **Run and Debug shows "Open a file which can be debugged or run" instead of "o4c REPL
  (debug)"**: VS Code only auto-loads `.vscode/launch.json` relative to the currently *open
  folder*. If you opened a parent directory (e.g. `D:\Open4Coding`) instead of `o4c-agent`
  itself, the config won't be found even though the file exists on disk. Fix: **File > Open
  Folder...** and open `o4c-agent` directly, not its parent.
- **`o4c: command not found` / "not recognized" in the terminal**: `npm link` (part of the main
  README's setup) registers the global `o4c` command — if it was skipped, or if you're in a
  terminal session that was already open *before* running it, `o4c` won't resolve. Run
  `npm link` from the project root, then open a **new** terminal (PATH is read once per shell
  session, not live-reloaded) — `npx tsx src/cli.ts` works in the meantime without needing the
  link at all.

## Notes

- Each REPL turn calls the configured provider's real backend, same as one-shot mode. With
  `-p anthropic` (the default) that means real cost per turn — use `-p mock` or `-p local` for
  free iteration.
- `--image <path>` applies to every turn in a session, not just the first, since the flag is set
  once for the whole process.
