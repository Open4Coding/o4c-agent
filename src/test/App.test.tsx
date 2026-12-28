import { test, afterEach } from 'node:test';
import type { PlanHooks } from '../session/planAuthoring.js';
import type { CodeGraphSession } from '../graph/startup.js';
import { InfiniteContextStore as PlanTestStore } from '../session/infiniteContextStore.js';
import assert from 'node:assert/strict';
import React from 'react';
import { render } from 'ink-testing-library';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseHooks, setHooks } from '../session/hooks.js';
import { App } from '../ui/App.js';
import { askUserHandler } from '../tools/askUser.js';
import type { OsKey } from '../ui/platform.js';
import { AgentLoop } from '../agent/loop.js';
import { contextWindowTypeControl, type ContextWindowTypeControl } from '../agent/contextWindowType.js';
import { MockProvider } from '../providers/mock.js';
import { defaultTools } from '../tools/index.js';
import type { Tool } from '../tools/types.js';
import { parseServers } from '../mcp/serverConfig.js';
import { proxyTools } from '../mcp/toolProxy.js';
import { SessionStore } from '../session/sessionStore.js';
import { RunLogger } from '../session/runLog.js';
import { ConfigStore } from '../session/configStore.js';
import { UsageStore } from '../session/usageStore.js';
import {
  userInputEntry,
  aiResponseEntry,
  aiThinkEntry,
  aiToolCallEntry,
  aiToolCallResponseEntry,
  toWireMessages,
  type ContextEntry,
} from '../agent/contextEntry.js';
import type { CompletionRequest, CompletionResponse, LLMProvider, Message } from '../providers/types.js';
import type { Mode } from '../ui/modePolicy.js';
import type { SessionView } from '../ui/formatEntries.js';
import type { CommandInfo, McpPromptRef } from '../ui/slashCommand.js';
import type { ServerProbe, ServerStatus } from '../providers/local.js';
import { ServerUnavailableError } from '../providers/types.js';

// Simulates a turn that never comes back (a hung/runaway local-model generation) so tests can
// verify /exit isn't stuck waiting behind it in the FIFO queue.
class HangingProvider implements LLMProvider {
  readonly name = 'hanging';
  complete(_request: CompletionRequest): Promise<CompletionResponse> {
    return new Promise(() => {});
  }
}

// Simulates a turn that hangs until cancelled - unlike HangingProvider (which never settles at
// all, for the /exit-bypasses-the-queue test), this one respects the signal AgentLoop passes
// through from App.tsx's Escape handler, the same way a real fetch/SDK call would reject once
// aborted. Lets a test verify the actual UI wiring (Escape -> abort -> restored prompt), not just
// AgentLoop's own rollback logic (already covered directly in loop.test.ts).
class AbortAwareHangingProvider implements LLMProvider {
  readonly name = 'abort-aware-hanging';
  // Observable from a test without needing to catch the rejection itself - lets a test confirm
  // the signal actually fired (e.g. /clear mid-turn) without also having to handle/await the
  // rejected promise this class's own call site never awaits either.
  public aborted = false;
  complete(request: CompletionRequest): Promise<CompletionResponse> {
    return new Promise((_, reject) => {
      request.signal?.addEventListener('abort', () => {
        this.aborted = true;
        reject(new Error('simulated in-flight cancellation'));
      });
    });
  }
}

// Ignores any abort signal entirely and just resolves normally after a fixed delay - simulates
// the exact case Escape/Ctrl+C's abort attempt can't help with (whatever's stuck never actually
// checks the signal), used to prove the turnGenerationRef guard: an abandoned call settling late
// must never clobber a newer generation's visible state.
class DelayedAnswerProvider implements LLMProvider {
  readonly name = 'delayed-test';
  constructor(private delayMs: number) {}
  async complete(_request: CompletionRequest): Promise<CompletionResponse> {
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    return { content: 'stale answer, arrived too late', toolCalls: [], stopReason: 'end_turn' };
  }
}

// Simulates a "explore the codebase"-style turn that calls a tool many times in a row, so tests
// can verify the display collapses past the cap instead of flooding the screen (the actual bug
// the user hit and diagnosed themselves).
class ManyToolCallsProvider implements LLMProvider {
  readonly name = 'many-tool-calls';
  private calls = 0;

  constructor(private totalCalls: number) {}

  async complete(_request: CompletionRequest): Promise<CompletionResponse> {
    if (this.calls < this.totalCalls) {
      this.calls += 1;
      return {
        content: '',
        toolCalls: [
          { id: `call-${this.calls}`, name: 'read_file', input: { path: `nonexistent-${this.calls}.txt` } },
        ],
        stopReason: 'tool_use',
      };
    }
    return { content: 'done scanning', toolCalls: [], stopReason: 'end_turn' };
  }
}

// Calls write_file once (at a caller-chosen path) then ends the turn - lets mode-system tests
// verify real end-to-end behavior (file created or not) rather than just checking UI text.
class WriteFileProvider implements LLMProvider {
  readonly name = 'write-file-test';
  private called = false;
  constructor(private targetPath: string, private fileContent = 'hello') {}
  async complete(_request: CompletionRequest): Promise<CompletionResponse> {
    if (!this.called) {
      this.called = true;
      return {
        content: '',
        toolCalls: [{ id: 'w1', name: 'write_file', input: { path: this.targetPath, content: this.fileContent } }],
        stopReason: 'tool_use',
      };
    }
    return { content: 'done', toolCalls: [], stopReason: 'end_turn' };
  }
}

// Calls write_file twice, sequentially, across two separate provider responses (not two calls in
// one response) - lets a test switch mode in the gap between them, simulating a real mid-turn
// mode change during a long multi-iteration turn.
class TwoWriteFileProvider implements LLMProvider {
  readonly name = 'two-write-file-test';
  private step = 0;
  constructor(private path1: string, private path2: string) {}
  async complete(_request: CompletionRequest): Promise<CompletionResponse> {
    if (this.step === 0) {
      this.step = 1;
      return {
        content: '',
        toolCalls: [{ id: 'w1', name: 'write_file', input: { path: this.path1, content: 'first' } }],
        stopReason: 'tool_use',
      };
    }
    if (this.step === 1) {
      this.step = 2;
      return {
        content: '',
        toolCalls: [{ id: 'w2', name: 'write_file', input: { path: this.path2, content: 'second' } }],
        stopReason: 'tool_use',
      };
    }
    return { content: 'done', toolCalls: [], stopReason: 'end_turn' };
  }
}

// Captures the systemPrompt actually sent on the most recent request, then ends the turn - lets a
// test verify modeInstruction really reaches the provider through App.tsx's real wiring, not just
// AgentLoop's own unit tests (loop.test.ts already covers the string-concatenation logic itself).
class RecordingProvider implements LLMProvider {
  readonly name = 'recording';
  lastSystemPrompt = '';
  /** Everything the model was told: system prompt plus every message's text (the mode note lives
   * in history since plan 0006 A5). */
  lastRequestText = '';
  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    this.lastRequestText = [request.systemPrompt ?? '', ...request.messages.map((m) => m.content)].join('\n');
    // `systemPrompt` is optional on the request, and '' is the right stand-in for absent here:
    // every assertion on this field is a `match`, which no pattern in this file satisfies on an
    // empty string, so a missing prompt still fails rather than passing vacuously.
    this.lastSystemPrompt = request.systemPrompt ?? '';
    return { content: 'done', toolCalls: [], stopReason: 'end_turn' };
  }
}

// Returns a <think> block plus a tool call first, then the final answer (no think) on the second
// response - the real await on tool execution in between (loop.ts) gives React/Ink an actual
// yield point to commit the intermediate "[think] .../[tool] ..." live frame before the turn
// finishes, unlike a single-response think+answer turn where both onEvent calls fire
// back-to-back with nothing async between them to force a separate render commit.
class ThinkingWithToolProvider implements LLMProvider {
  readonly name = 'thinking-tool-test';
  private step = 0;
  async complete(_request: CompletionRequest): Promise<CompletionResponse> {
    if (this.step === 0) {
      this.step = 1;
      return {
        content: '<think>let me check the file first</think>',
        toolCalls: [{ id: 't1', name: 'read_file', input: { path: 'x' } }],
        stopReason: 'tool_use',
      };
    }
    return { content: 'The answer is 4.', toolCalls: [], stopReason: 'end_turn' };
  }
}

// Streams reasoning in two chunks and then calls a tool. The first chunk flushes the instant it
// arrives (a kind change always does); the second is still sitting in the delta-coalescing buffer
// when the tool call lands - which is exactly the window the 2026-10-24 ordering bug lived in.
class SplitThinkThenToolProvider implements LLMProvider {
  readonly name = 'split-think-tool-test';
  private step = 0;
  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    if (this.step === 0) {
      this.step = 1;
      request.onToken?.('THINKHEAD', 'think');
      request.onToken?.(' THINKTAIL', 'think');
      return {
        content: '<think>THINKHEAD THINKTAIL</think>',
        toolCalls: [{ id: 't1', name: 'read_file', input: { path: 'x.txt' } }],
        stopReason: 'tool_use',
      };
    }
    return { content: 'ANSWERMARK', toolCalls: [], stopReason: 'end_turn' };
  }
}

// Thinks for ~300 ms, then answers for ~200 ms, and reports a server prefill of 1.2 s.
class TimedThinkProvider implements LLMProvider {
  readonly name = 'timed-think-test';
  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    request.onToken?.('pondering', 'think');
    await new Promise((resolve) => setTimeout(resolve, 300));
    request.onToken?.('PHASEANSWER', 'text');
    await new Promise((resolve) => setTimeout(resolve, 200));
    return { content: 'PHASEANSWER', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, prefillMs: 1_200 } };
  }
}

// Streams a real 'think' chunk via onToken, then pauses (until the test calls resume()) before
// streaming the real answer and resolving - lets a test inspect the LIVE frame mid-turn, the
// actual behavior being tested (a live "[think]" label the instant reasoning starts streaming,
// not just a post-hoc one after the turn completes).
class StreamingThinkProvider implements LLMProvider {
  readonly name = 'streaming-think-test';
  private release!: () => void;
  private paused: Promise<void>;
  constructor() {
    this.paused = new Promise((resolve) => {
      this.release = resolve;
    });
  }
  resume(): void {
    this.release();
  }
  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    request.onToken?.('reasoning about it', 'think');
    await this.paused;
    request.onToken?.('the final answer', 'text');
    return { content: 'the final answer', toolCalls: [], stopReason: 'end_turn' };
  }
}

// Same streamed think-then-pause shape as StreamingThinkProvider, but after resuming it streams
// the answer and then hangs forever instead of resolving - gives a test a deterministic window
// where the think block has already ended (so Esc should stop at once, no "Stop now?" check) while
// a turn is still genuinely in flight to press Esc against.
class ThinkThenHangingTextProvider implements LLMProvider {
  readonly name = 'think-then-hanging-text-test';
  private release!: () => void;
  private paused: Promise<void>;
  constructor() {
    this.paused = new Promise((resolve) => {
      this.release = resolve;
    });
  }
  resume(): void {
    this.release();
  }
  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    request.onToken?.('reasoning about it', 'think');
    await this.paused;
    request.onToken?.('the final answer', 'text');
    // Abort-aware, like AbortAwareHangingProvider above - Esc's abortTurn() only has something to
    // observe if the fake actually reacts to the signal, same as a real provider would.
    return new Promise((_, reject) => {
      request.signal?.addEventListener('abort', () => reject(new Error('simulated in-flight cancellation')));
    });
  }
}

// Fires many single-character onToken calls in one tight, synchronous burst (no awaits between
// them) before resolving - the most demanding case for App.tsx's delta-buffering throttle
// (deltaBufferRef/flushDeltaBuffer), since every one of these arrives within the same handful of
// flush windows rather than spread out like a real model's own token pacing would be.
class RapidChunkProvider implements LLMProvider {
  readonly name = 'rapid-chunk-test';
  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    const full = 'the quick brown fox jumps over the lazy dog';
    for (const ch of full) request.onToken?.(ch, 'text');
    return { content: full, toolCalls: [], stopReason: 'end_turn' };
  }
}

// Calls run_shell once with a harmless command, then ends the turn.
class RunShellProvider implements LLMProvider {
  readonly name = 'run-shell-test';
  private called = false;
  async complete(_request: CompletionRequest): Promise<CompletionResponse> {
    if (!this.called) {
      this.called = true;
      return {
        content: '',
        toolCalls: [{ id: 's1', name: 'run_shell', input: { command: 'echo hi' } }],
        stopReason: 'tool_use',
      };
    }
    return { content: 'done', toolCalls: [], stopReason: 'end_turn' };
  }
}

const ENTER = String.fromCharCode(13);
const ESCAPE = String.fromCharCode(27);
const UP = String.fromCharCode(27) + '[A';
const DOWN = String.fromCharCode(27) + '[B';
const TAB = String.fromCharCode(9);

// Default bumped from 10ms to 30ms - React 19 + Ink 7's internal scheduling (useEffectEvent,
// discreteUpdates) takes measurably longer to settle a keypress into a committed state update
// than the previous stack did. Confirmed empirically (SelectList): 10ms was flaky, 20ms was
// reliable in isolation; 30ms gives margin for real test-runner contention. Explicit tick(N)
// call sites below with N<30 (e.g. between a DOWN and the ENTER that follows it) are bumped to
// match for the same reason - they hit the identical settle-time issue.
//
// WHICH TO USE, tick or waitFor - the rule behind item 7 on the NextUp list. A POSITIVE assertion
// ("this appeared", "the file was written", "the provider was called") must be reached with
// `waitFor`, never by sleeping a fixed number of milliseconds: these tests drive real async chains
// (provider -> toolPolicy -> tool execution -> turn finish -> repaint), every one of them passes in
// isolation, and under the load of a 996-test run the slowest link crosses whatever tick was
// guessed. That is exactly how it failed on 2026-10-13 - "Auto Mode runs write_file with no
// confirmation prompt at all" died on ENOENT after a 100ms tick, having never failed alone.
// A NEGATIVE assertion ("no dialog appeared", "nothing repainted", "the list stayed open") is the
// opposite case: there is no condition to poll for, so a deliberate `tick(N)` IS the test, and N is
// the window in which the thing had its chance to happen. Those are left alone on purpose.
function tick(ms = 30): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function submit(stdin: { write: (data: string) => void }, text: string): Promise<void> {
  for (const ch of text) {
    stdin.write(ch);
    await tick();
  }
  stdin.write(ENTER);
  await tick();
}

async function type(stdin: { write: (data: string) => void }, text: string): Promise<void> {
  for (const ch of text) {
    stdin.write(ch);
    await tick();
  }
}

// InputBox reports its live value to App via a onChange effect, not synchronously with the
// keystroke - under tsx's on-the-fly transpilation that extra render cycle can occasionally take
// longer to settle than any fixed delay reliably covers. Polling instead of sleeping a fixed
// amount avoids that flakiness without just guessing at a bigger number.
async function waitFor(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 10000,
): Promise<void> {
  const start = Date.now();
  let lastError: unknown;
  for (;;) {
    try {
      if (await check()) return;
      lastError = undefined;
    } catch (error) {
      // A throwing predicate means "not ready yet", not "failed". The run-log tests read a file
      // whose path `RunLogger.getFilePath()` returns as soon as it is decided, while the file
      // itself is created by a fire-and-forget write - so `readFile` legitimately throws ENOENT
      // until that write lands, which under full-suite load is sometimes several polls later.
      // Letting the throw escape made those tests fail intermittently with an error that pointed
      // at the filesystem rather than at anything the test was actually asserting. The error is
      // kept so a genuine one still surfaces if the wait times out rather than vanishing.
      lastError = error;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(
        `waitFor: condition was not met within the timeout${lastError ? ` (last error: ${String(lastError)})` : ''}`,
      );
    }
    await tick(100);
  }
}

/**
 * One row of a jsonl log, as loosely typed as `JSON.parse` itself returns.
 *
 * These assertions reach into arbitrary nested payloads (`row.request.messages`), which a
 * `Record<string, unknown>` would turn into a cast at every site for no safety the assertions do
 * not already give - the log format is exactly what the test is checking.
 */
type LoggedRow = Record<string, any>;

/**
 * Waits for a jsonl log file to hold complete rows, and returns them parsed.
 *
 * These logs are appended by fire-and-forget writes that the UI never awaits, so a read can land
 * between the bytes of a line and leave the last one as half a JSON object. Parsing inside the
 * predicate makes that "not ready yet" - `waitFor` treats a throw as a retry - instead of a
 * `SyntaxError: Unexpected end of JSON input` thrown after the wait, pointing at JSON.parse
 * rather than at anything the test is about.
 *
 * Found in a full run (2026-10-14): "/help lists every command" died exactly that way, having
 * never failed when run alone. Same family as the fixed-`tick()` flakes - the condition being
 * waited for was "some lines exist", when what the test needed was "the lines are complete".
 */
async function waitForLogRows(
  path: string,
  done: (rows: LoggedRow[]) => boolean,
  timeoutMs?: number,
): Promise<LoggedRow[]> {
  let rows: LoggedRow[] = [];
  await waitFor(async () => {
    const raw = await readFile(path, 'utf-8');
    rows = raw
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LoggedRow);
    return done(rows);
  }, timeoutMs);
  return rows;
}

// Ink's Static component commits content as a one-time append rather than redrawing it in every
// subsequent frame - the mock stdout's lastFrame() can legitimately miss earlier-committed static
// blocks if a later live-only re-render happened after. Checking across every captured frame is
// the robust way to assert "this text appeared at some point," matching what Static is actually
// for (permanent scrollback), not "this text is in the current frame."
/** Markers for the full-view streaming test below - each has to be unique in the output, and
 * each think chunk ends in a newline so it commits immediately instead of waiting in the tail. */
const THINK_HEAD_MARK = `HEADMARK the first thing it reasoned${'\n'}`;
const THINK_TAIL_MARK = `TAILMARK the last thing it reasoned${'\n'}`;
const ANSWER_MARK = `ANSWERMARK the answer${'\n'}`;

/**
 * A two-column picker row on screen: its name and its description, whatever width the list padded
 * between them. SelectList aligns every description to a column computed from the whole item set,
 * so the gap is not a fixed string and an exact-text `includes` would pin the test to today's
 * longest name.
 */
function hasRow(text: string, name: string, description: string): boolean {
  return text.replace(/\s+/g, ' ').includes(`${name} ${description}`);
}

function anyFrameHasRow(frames: string[], name: string, description: string): boolean {
  return frames.some((f) => hasRow(f, name, description));
}

function anyFrameIncludes(frames: string[], text: string): boolean {
  return frames.some((f) => f.includes(text));
}

/** Same, but blind to where the terminal wrapped the line - a sentence longer than the width is
 * broken across rows, so `includes` on the raw frame misses a message that is plainly on screen. */
function anyFrameSays(frames: string[], text: string): boolean {
  const flat = (v: string) => v.replace(/\s+/g, ' ');
  return frames.some((f) => flat(f).includes(flat(text)));
}

// Every render() left mounted for the rest of the process, across every test in this file - this
// was harmless under the previous Ink 5/React 18 stack (each test's fake stdin/stdout are their
// own separate objects) but causes real cross-test interference under Ink 7/React 19 (observed:
// otherwise-correct DOWN/ENTER interactions in a later test failing only when the full suite
// runs, never in isolation - dozens of accumulated live instances is the actual variable). Track
// every instance `setup()` creates and unmount them all after each test via node:test's
// `afterEach`, rather than touching every individual test to do it manually.
let liveInstances: Array<{ unmount: () => void }> = [];
afterEach(() => {
  for (const instance of liveInstances) instance.unmount();
  liveInstances = [];
});

async function setup(opts: {
  dir: string;
  provider?: LLMProvider;
  // As if this process had been launched via `--resume <id>` (a /resume restart handoff) -
  // see the "launched with an initial session" test below for what this actually covers.
  // Mirrors AppProps.initialSession. `inputHistory` was missing here while the real prop had it,
  // so the resume test below passed it, `setup` forwarded it (it hands the whole object over), and
  // the test genuinely worked - but only because nothing typechecked this file until NextUp 35.
  initialSession?: { id: string; title: string; messages: Message[]; entries?: ContextEntry[]; inputHistory?: string[] };
  // Only relevant to Plan-Write mode tests - scopes its write_file exception to
  // `<projectRoot>/.o4c/plans/`. Omitted (as every non-Plan-Write test does) means Plan-Write
  // behaves exactly like plain Plan (see modePolicy.ts's plansDirFor(undefined) fallback).
  projectRoot?: string;
  // Test isolation for /config-global-highlightcolor - see AppProps.configGlobalDir's own doc
  // comment. Omitted means the real ~/.o4c, exactly like every other test that never touches it.
  configGlobalDir?: string;
  aiName?: string;
  // Mirrors the AppProps of the same names - off/undefined for every test that doesn't exercise the
  // end-of-turn session reload.
  reloadAfterTurn?: boolean;
  initialMode?: Mode;
  sessionView?: SessionView;
  // Front-end checklist #11's startup tip. Off for every test that is not about it, matching a
  // user who has already been taught (cli.ts is what decides this in a real launch).
  showTabHint?: boolean;
  // The local-server wait box (see ServerDownPicker): how the server answered at launch, how to re-check it, and
  // how fast to poll while waiting.
  serverStatus?: ServerStatus;
  probeServer?: () => Promise<ServerProbe>;
  onServerRecovered?: (probe: ServerProbe) => void;
  serverPollMs?: number;
  os?: OsKey;
  // The session's carried-over token counts and active time (0002 item 7). Omitted by every test
  // that is not about them, exactly like an untrusted run, where the footer falls back to this
  // process's own figures.
  usageStore?: UsageStore;
  // The id cli.ts decides at startup (NextUp item 13). Omitted, the first save mints one, as before.
  sessionId?: string;
  // The live context window type (NextUp item 23). Only the /set-contextwindowtype tests pass it.
  contextWindowType?: ContextWindowTypeControl;
  // /worked's action. Only the /worked test passes it; absent is a session with no history store.
  markWorked?: (arg: string) => string;
  // Plans (brief 0005). Only the /plan tests pass it; absent is a session with no history store.
  plans?: PlanHooks;
  // The loop's tool list. Only the MCP test below passes this; everything else gets the real
  // built-ins, as a real launch does.
  tools?: Tool[];
  // The MCP command surface (item 21e). Only the /mcp tests pass these; undefined elsewhere is
  // exactly a session with no MCP layer, which is what most launches are.
  mcpPromptCommands?: Promise<readonly CommandInfo[]>;
  // The code graph, for the footer's `bg:` part. Only the background-activity test passes it.
  codeGraph?: CodeGraphSession;
  announceIndexing?: boolean;
  // The first start ever (no global config): /setup runs by itself.
  firstRun?: boolean;
  mcpStatusReport?: () => readonly string[];
  expandMcpPrompt?: (
    ref: McpPromptRef,
    args: Record<string, string>,
  ) => Promise<{ readonly text: string; readonly notes: readonly string[] }>;
}) {
  const store = new SessionStore(opts.dir);
  const runLogger = new RunLogger(join(opts.dir, 'logs'));
  const fullContextLogger = new RunLogger(join(opts.dir, 'logs'), 'FULLCONTEXT');
  const loop = new AgentLoop(opts.provider ?? new MockProvider(), opts.tools ?? defaultTools, 'test system prompt');
  // /clear and /resume now hand off to a brand-new process instead of resetting state
  // in-place (see AppProps.restart's doc comment) - nothing to actually spawn in a test, so this
  // just records what App asked for.
  const restartCalls: Array<string | undefined> = [];
  const restartModes: Array<Mode | undefined> = [];
  const restartFromConfig: boolean[] = [];
  const restart = (resumeId?: string, mode?: Mode, fromConfig?: boolean) => {
    restartCalls.push(resumeId);
    restartModes.push(mode);
    restartFromConfig.push(fromConfig === true);
  };
  const instance = render(
    React.createElement(App, {
      loop,
      sessionStore: store,
      runLogger,
      fullContextLogger,
      initialSession: opts.initialSession,
      sessionId: opts.sessionId,
      contextWindowType: opts.contextWindowType,
      markWorked: opts.markWorked,
      plans: opts.plans,
      restart,
      projectRoot: opts.projectRoot,
      model: 'test-model',
      provider: 'mock',
      baseUrl: '',
      initialHighlightColor: '#FFBF00',
      configGlobalDir: opts.configGlobalDir,
      aiName: opts.aiName,
      reloadAfterTurn: opts.reloadAfterTurn,
      initialMode: opts.initialMode,
      sessionView: opts.sessionView,
      showTabHint: opts.showTabHint,
      serverStatus: opts.serverStatus,
      probeServer: opts.probeServer,
      onServerRecovered: opts.onServerRecovered,
      serverPollMs: opts.serverPollMs,
      firstRun: opts.firstRun,
      os: opts.os,
      usageStore: opts.usageStore,
      mcpPromptCommands: opts.mcpPromptCommands,
      codeGraph: opts.codeGraph,
      announceIndexing: opts.announceIndexing,
      mcpStatusReport: opts.mcpStatusReport,
      expandMcpPrompt: opts.expandMcpPrompt,
    }),
  );
  liveInstances.push(instance);
  await tick();
  return { ...instance, loop, store, runLogger, fullContextLogger, restartCalls, restartModes, restartFromConfig };
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'o4c-app-test-'));
  try {
    await fn(dir);
  } finally {
    // maxRetries/retryDelay (Node's own option, not hand-rolled): App.tsx's run-log write is
    // intentionally fire-and-forget (`void runLogger.log(...)`), so a test can reach this
    // cleanup before that last write has actually landed on disk - deleting the directory out
    // from under an in-flight Windows file handle throws ENOTEMPTY, not ENOENT, so `force`
    // alone doesn't cover it.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('startup splash header shows the word-mark, provider/model, and starting mode', async () => {
  await withTempDir(async (dir) => {
    const { lastFrame } = await setup({ dir });
    const frame = lastFrame() ?? '';

    assert.match(frame, /█████/); // the word-mark itself
    assert.match(frame, /mock · test-model/); // no baseUrl segment - provider isn't 'local'
    assert.match(frame, /Mode: Manual/); // AgentLoop/App always start in Manual mode
    assert.match(frame, /Type your request, or \/ to see available commands\./);
  });
});

test('the footer is three lines, in order, with the model and dir line last', async () => {
  await withTempDir(async (dir) => {
    const { lastFrame } = await setup({ dir });
    const frameLines = (lastFrame() ?? '').split('\n').map((l) => l.trimEnd());

    // Found by content rather than by a fixed offset from the status line: the point of this test
    // is the ORDER of the three lines, and line 1 legitimately wraps to a second row on a narrow
    // terminal (at this harness's 100 columns it already does - the elapsed clock spills over).
    // Asserting `status + 1` made a wrap look like a reordering, which is a different bug.
    // The splash header names the starting mode too, so anchor on the status bar's own hint,
    // which only it renders.
    const status = frameLines.findIndex((l) => l.includes('/mode or Tab'));
    assert.ok(status >= 0, 'no status line in the frame');
    // The key hints share the status line now instead of occupying a fourth line below.
    assert.match(frameLines[status], /Esc stop · Enter steers · Ctrl\+Q queues/, `hints belong on the status line: ${frameLines[status]}`);
    // The two settings lead line 2, in that order, with the token totals after them - they are not
    // on line 1, which was running to ~126 columns with them on it.
    const settings = frameLines.findIndex((l) => /^view: (compact|full) \| Think: \w+ \| [ts]-tks: /.test(l));
    assert.ok(
      settings > status,
      `settings should lead the token line, flush left: ${frameLines.slice(status).join(' / ')}`,
    );
    assert.equal(/view:|Think:/.test(frameLines[status]), false, `settings left line 1: ${frameLines[status]}`);
    // Deliberately not pinned to "| dir: ": the branch segment sits between the model and the
    // directory once the asynchronous git read lands (`◆ model | main · dir: ...`), so a regex
    // requiring them adjacent passes or fails on whether that read beat this assertion - it was
    // failing exactly that way when this file is run on its own rather than under full-suite
    // load. What the test is about is the order and the flush-left start, both still checked.
    assert.match(frameLines[settings + 1], /^◆ .*dir: /, `model and dir line should be last, flush left: ${frameLines[settings + 1]}`);
  });
});

test("the footer's third line shows where the last turn's time went: prefill, think, answer", async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, lastFrame } = await setup({ dir, provider: new TimedThinkProvider() });
    assert.equal(lastFrame()!.includes('prefill '), false, 'nothing before the first turn');
    await submit(stdin, 'go');
    await waitFor(() => anyFrameIncludes(frames, 'PHASEANSWER'));
    await tick(800);
    const line = lastFrame()!.split('\n').find((l) => l.includes('prefill ')) ?? '';
    const m = /prefill 1\.2s · think (\d+\.\d)s · answer (\d+\.\d)s/.exec(line);
    assert.ok(m, `the split is on the line: ${line}`);
    assert.ok(Number(m[1]) >= 0.2 && Number(m[1]) < 2, `think ~0.3s: ${line}`);
    assert.ok(Number(m[2]) >= 0.1 && Number(m[2]) < 2, `answer ~0.2s: ${line}`);
    assert.match(line, /dir: /, 'on the model/dir line');
  });
});

const execFileAsync = promisify(execFile);

// The branch has been in the footer since 2026-10-01 with no test behind it, and the dirty marker
// added beside it 2026-10-11 is the half that is easy to get wrong on screen - so this covers both
// ends of that bar at once, against a real repository rather than a stubbed reader.
test('the footer names the branch, with a * when the tree has uncommitted changes', async () => {
  await withTempDir(async (dir) => {
    // `git init <path>` creates the directory itself, so there is nothing to mkdir first.
    const projectRoot = join(dir, 'repo');
    const id = ['-c', 'user.email=test@example.com', '-c', 'user.name=Test'];
    await execFileAsync('git', ['init', '-q', '-b', 'main', projectRoot]);
    await writeFile(join(projectRoot, 'tracked.txt'), 'first', 'utf-8');
    await execFileAsync('git', [...id, 'add', 'tracked.txt'], { cwd: projectRoot });
    await execFileAsync('git', [...id, 'commit', '-q', '-m', 'first'], { cwd: projectRoot });

    const clean = await setup({ dir: join(dir, 'clean-sessions'), projectRoot });
    // The branch arrives from an effect, so it is not in the first frame.
    await waitFor(() => /main · dir: /.test(clean.lastFrame() ?? ''));
    assert.equal(/main\*/.test(clean.lastFrame() ?? ''), false, 'a clean tree gets no marker');

    // Now dirty the tree and mount a second app, rather than waiting for this one to refresh:
    // the refresh is keyed on a turn finishing, and this test has no reason to run a turn.
    await writeFile(join(projectRoot, 'tracked.txt'), 'changed', 'utf-8');
    const dirty = await setup({ dir: join(dir, 'dirty-sessions'), projectRoot });
    await waitFor(() => /main\*/.test(dirty.lastFrame() ?? ''));
  });
});

// Front-end checklist #11. cli.ts decides WHETHER to teach (tabHint.test.ts covers that policy);
// these cover what the app does with the answer.
test('the startup banner teaches Tab when asked to, naming the cycle it actually performs', async () => {
  await withTempDir(async (dir) => {
    const { lastFrame } = await setup({ dir, showTabHint: true });
    const frame = lastFrame() ?? '';
    assert.match(frame, /Tip: press Tab to cycle modes/);
    // The listed cycle is derived from MODES, so this asserts the ends of the real order rather
    // than a copy of it - a reordering must not be able to leave the tip quietly lying.
    assert.match(frame, /Manual .* Ultra-Plan/);
  });
});

test('the banner says nothing about Tab once the tip has retired', async () => {
  await withTempDir(async (dir) => {
    const { lastFrame } = await setup({ dir });
    const frame = lastFrame() ?? '';
    assert.equal(/Tip: press Tab/.test(frame), false);
    // The always-live status line still mentions it - that is the hint the tip was added to stop
    // relying on, not a second copy of the tip, and it must survive the tip retiring.
    assert.match(frame, /\(\/mode or Tab\)/);
  });
});

test('a command that throws shows the error and gives the input back', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    await mkdir(configGlobalDir, { recursive: true });
    // A config file that is not JSON: reading it throws inside the command.
    await writeFile(join(configGlobalDir, 'config.json'), '{ not json', 'utf-8');
    const { stdin, frames } = await setup({ dir, configGlobalDir });
    await submit(stdin, '/config-global-autosuggest x');
    await waitFor(() => anyFrameIncludes(frames, '/config-global-autosuggest x failed:'));
    // Not stuck: the next command runs instead of being queued behind a turn that never ended.
    await submit(stdin, '/keyboard nosuchos');
    await waitFor(() => anyFrameIncludes(frames, 'Usage: /keyboard [windows|mac|linux]'));
  });
});

test('/endpoint <name> selects a saved endpoint and restarts from config; an unknown name changes nothing', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    await mkdir(configGlobalDir, { recursive: true });
    await writeFile(
      join(configGlobalDir, 'config.json'),
      JSON.stringify({ provider: 'local', endpoints: { bedrock: { url: 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1', model: 'openai.gpt-oss-20b-1:0' } } }),
      'utf-8',
    );
    const { stdin, frames, restartCalls, restartFromConfig } = await setup({ dir, configGlobalDir });
    await submit(stdin, '/endpoint nosuch');
    await waitFor(() => anyFrameIncludes(frames, 'No endpoint named "nosuch"'));
    assert.equal(restartCalls.length, 0);
    await submit(stdin, '/endpoint bedrock');
    await waitFor(() => restartCalls.length === 1);
    assert.deepEqual(restartFromConfig, [true], 'the new process reads the provider from config, not from this one');
    assert.equal(JSON.parse(await readFile(join(configGlobalDir, 'config.json'), 'utf-8')).provider, 'bedrock');
  });
});

test('typing "/endpoint " drops down the endpoint names, narrowing as you type; Enter picks the selected one', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    await mkdir(configGlobalDir, { recursive: true });
    await writeFile(
      join(configGlobalDir, 'config.json'),
      JSON.stringify({
        provider: 'local',
        endpoints: {
          'amd-q8': { url: 'http://box:8741', model: 'qwen4-q8', local: true },
          'amd-q4': { url: 'http://box:8742', model: 'qwen4-q4', local: true },
          bedrock: { url: 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1', model: 'openai.gpt-oss-20b-1:0' },
        },
      }),
      'utf-8',
    );
    const { stdin, frames, restartCalls } = await setup({ dir, configGlobalDir });
    await type(stdin, '/endpoint ');
    await waitFor(() => anyFrameHasRow(frames, 'amd-q8', 'local server at http://box:8741'));
    // The harness runs on the `mock` provider, so no row is marked "(in use)" here.
    assert.ok(anyFrameHasRow(frames, 'local', 'your own model server'), '/endpoint also offers the built-ins');
    assert.ok(anyFrameHasRow(frames, 'bedrock', 'openai.gpt-oss-20b-1:0'));
    await type(stdin, 'amd-q4');
    await waitFor(() => !(frames.at(-1) ?? '').includes('amd-q8 - local server'));
    stdin.write(ENTER);
    await waitFor(() => restartCalls.length === 1);
    assert.equal(JSON.parse(await readFile(join(configGlobalDir, 'config.json'), 'utf-8')).provider, 'amd-q4');
  });
});

test('typing "/endpoint-close " lists only local endpoints', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    await mkdir(configGlobalDir, { recursive: true });
    await writeFile(
      join(configGlobalDir, 'config.json'),
      JSON.stringify({
        provider: 'local',
        endpoints: {
          'amd-q8': { url: 'http://box:8741', model: 'qwen4-q8', local: true },
          bedrock: { url: 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1', model: 'openai.gpt-oss-20b-1:0' },
        },
      }),
      'utf-8',
    );
    const { stdin, frames } = await setup({ dir, configGlobalDir });
    await type(stdin, '/endpoint-close ');
    await waitFor(() => anyFrameHasRow(frames, 'amd-q8', 'local server at http://box:8741'));
    const last = frames.at(-1) ?? '';
    assert.ok(!last.includes('bedrock'), 'a hosted endpoint has no model to close');
    assert.ok(!last.includes('anthropic'));
  });
});

test('/set-AIName saves the name to the global config, shows it, and clear removes it', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    await mkdir(configGlobalDir, { recursive: true });
    await writeFile(join(configGlobalDir, 'config.json'), '{}', 'utf-8');
    const { stdin, frames } = await setup({ dir, configGlobalDir });
    const saved = async () => JSON.parse(await readFile(join(configGlobalDir, 'config.json'), 'utf-8')).aiName;
    await submit(stdin, '/set-AIName   Phoebe ');
    await waitFor(() => anyFrameIncludes(frames, 'AI name set to Phoebe (global)'));
    assert.equal(await saved(), 'Phoebe');
    await submit(stdin, `/set-AIName ${'x'.repeat(30)}`);
    await waitFor(() => anyFrameIncludes(frames, 'longer than 24 characters'));
    assert.equal(await saved(), 'Phoebe', 'a refused name changes nothing');
    await submit(stdin, '/set-AIName clear');
    await waitFor(() => anyFrameIncludes(frames, 'AI name back to the default, Glitch'));
    assert.equal(await saved(), undefined);
  });
});

test('the startup screen says the AI name above the version, Glitch until one is set', async () => {
  await withTempDir(async (dir) => {
    const { frames } = await setup({ dir, aiName: 'Phoebe' });
    await waitFor(() => anyFrameIncludes(frames, '█   █      █  █      My name is Phoebe'));
  });
  await withTempDir(async (dir) => {
    const { frames } = await setup({ dir });
    await waitFor(() => anyFrameIncludes(frames, 'My name is Glitch (/set-AIName to rename)'));
  });
});

test('/screenrefresh saves the session and reloads onto it, so the new process redraws it at the current size', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, restartCalls, restartFromConfig, store } = await setup({ dir, projectRoot: dir, provider: new ManyToolCallsProvider(0) });
    await submit(stdin, 'hello');
    await waitFor(() => anyFrameIncludes(frames, 'done scanning'));
    await submit(stdin, '/screenrefresh');
    await waitFor(() => restartCalls.length === 1);
    const saved = await store.readManifest();
    assert.equal(saved.length, 1, 'the session was saved before the reload');
    assert.equal(restartCalls[0], saved[0]!.id, 'and the reload resumes that same session');
    assert.deepEqual(restartFromConfig, [false], 'a plain reload, not a provider change');
  });
});

test('pressing Tab retires the tip for good, in the global scope', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    const { stdin, lastFrame } = await setup({ dir, configGlobalDir, showTabHint: true });
    stdin.write(TAB);
    await waitFor(() => (lastFrame() ?? '').includes('Mode set to Auto.'));
    // Written to the global file, not a project one: knowing a keyboard shortcut is a fact about
    // the user. Fire-and-forget in the handler, so the file lands a moment after the keypress.
    await waitFor(async () => {
      const raw = await readFile(join(configGlobalDir, 'config.json'), 'utf-8');
      return JSON.parse(raw).tabUsed === true;
    });
  });
});

test('holding Tab does not queue a write per keypress, only the first one counts', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    const { stdin, lastFrame } = await setup({ dir, configGlobalDir, showTabHint: true });
    for (let i = 0; i < 5; i++) stdin.write(TAB);
    await waitFor(() => (lastFrame() ?? '').includes('Mode set to '));
    await waitFor(async () => {
      const raw = await readFile(join(configGlobalDir, 'config.json'), 'utf-8');
      return JSON.parse(raw).tabUsed === true;
    });
    // Five presses, one key: the guard is a ref, so what this really checks is that the config
    // file is still well-formed rather than a race of five concurrent read-modify-writes.
    const raw = await readFile(join(configGlobalDir, 'config.json'), 'utf-8');
    assert.deepEqual(Object.keys(JSON.parse(raw)), ['tabUsed']);
  });
});

test('before any response, the token line shows a zero rate in the same shape as a real one', async () => {
  await withTempDir(async (dir) => {
    const { lastFrame } = await setup({ dir });
    // Every field holds one shape whether or not anything has been measured: `0 t/s` reads as
    // idle, where a swapped-in placeholder makes the eye re-read the column to see what it is.
    // Nothing has been spent either, so both totals are 0. No trusted project in this harness,
    // so there is no lifetime total to show - only the session half, this process's own spend.
    assert.match(lastFrame() ?? '', /s-tks: 0\u2191\/0\u2193\/0 t\/s/);
  });
});

/** A store standing in for one that has already lived through a reload or two: the session's
 * counters are on disk, and this process has spent nothing of its own yet. Its clock is frozen, so
 * `activeMs` is exactly what was stored rather than that plus however long the test took. */
async function seededUsageStore(
  dir: string,
  session: { input: number; output: number; requests: number; activeMs: number },
): Promise<UsageStore> {
  const file = join(dir, 'usage.json');
  await writeFile(
    file,
    JSON.stringify({
      version: 3,
      project: { input: session.input, output: session.output },
      sessions: { seeded: session },
    }),
    'utf-8',
  );
  const store = new UsageStore(
    file,
    () => ({ input: 0, output: 0, requests: 0, cached: 0, processed: 0, prefillMs: 0, draftN: 0, draftAccepted: 0 }),
    () => 0,
  );
  store.load('seeded');
  return store;
}

test('the footer clock shows the session active time, not this process uptime', async () => {
  await withTempDir(async (dir) => {
    // 0002 item 7: o4c reloads itself into a fresh process after most turns, so a clock counting
    // from mount restarted every turn or two and a long session read as a brand-new one. A fresh
    // process could not produce this figure on its own, which is what makes the assertion mean
    // something - the 69 minutes can only have come off the disk.
    const usageStore = await seededUsageStore(dir, { input: 0, output: 0, requests: 0, activeMs: 69 * 60_000 });
    const { lastFrame } = await setup({ dir, usageStore });
    // Matched against the whole frame rather than the status line: at this harness's 100 columns
    // the status line already wraps, and the clock is the segment that spills over.
    assert.match(lastFrame() ?? '', /1h 9m/, `clock should carry the stored session time: ${lastFrame()}`);
  });
});

test('/context reports the session counters rather than only this process', async () => {
  await withTempDir(async (dir) => {
    // Same reload, same reset: `loop.getUsage()` covers about one turn, so these three counters
    // used to start over while the session they claim to describe carried on.
    const usageStore = await seededUsageStore(dir, { input: 1_234, output: 56, requests: 7, activeMs: 0 });
    const { stdin, frames } = await setup({ dir, usageStore });
    await submit(stdin, '/context');
    await waitFor(() => anyFrameIncludes(frames, 'Session usage'));
    assert.ok(anyFrameIncludes(frames, 'Requests sent: 7'), 'requests should survive the reload');
    assert.ok(anyFrameIncludes(frames, 'Input tokens:  1234'), 'prompt tokens should survive the reload');
    assert.ok(anyFrameIncludes(frames, 'Output tokens: 56'), 'completion tokens should survive the reload');
    assert.ok(anyFrameIncludes(frames, 'Total tokens:  1290'), 'and the total is of those two');
  });
});

test('/exit bypasses the FIFO queue even while a turn is stuck processing, instead of sitting queued behind it', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir, provider: new HangingProvider() });

    // Kick off a turn that will never resolve, so isProcessing stays true indefinitely.
    await submit(stdin, 'this will hang forever');
    await tick(50);

    await submit(stdin, '/exit');
    await tick(50);

    // Before the fix, this would have been queued and shown as "Queued #1: /exit" until the
    // hung turn eventually finished - which for a genuinely hung request is never.
    assert.equal(anyFrameIncludes(frames, 'Queued #1: /exit'), false);
  });
});

test('Ctrl+K drops everything queued behind a busy turn, and the hint for it shows only while something is queued', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, lastFrame } = await setup({ dir, provider: new HangingProvider() });
    await submit(stdin, 'this will hang forever');
    await tick(50);
    assert.equal(anyFrameIncludes(frames, 'Ctrl+K drops'), false, 'no hint with nothing queued');

    await submit(stdin, '/usage');
    await submit(stdin, '/view-permissions');
    await tick(50);
    assert.ok(lastFrame()!.includes('Queued #2: /view-permissions'));
    assert.ok(lastFrame()!.includes('Ctrl+K drops all 2'));

    stdin.write('\x0b'); // Ctrl+K
    await tick(50);
    assert.equal(lastFrame()!.includes('Queued #1'), false, 'the queue is empty');
    assert.equal(lastFrame()!.includes('Ctrl+K drops'), false, 'and the hint is gone');
    assert.ok(anyFrameIncludes(frames, 'Dropped 2 waiting: /usage | /view-permissions'));
  });
});

test('/clear bypasses the FIFO queue even while a turn is busy, instead of firing silently once it finishes', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, restartCalls } = await setup({ dir, provider: new HangingProvider() });

    // Kick off a turn that will never resolve, so isProcessing stays true indefinitely.
    await submit(stdin, 'this will hang forever');
    await tick(50);

    await submit(stdin, '/clear');
    await tick(50);

    // Before the fix, this queued silently (shown only as "Queued #1: /clear") and only fired -
    // unannounced, no further keypress - once the hung turn eventually finished (never, here).
    // The real bug this reproduces: a /clear typed while busy appeared to reset the screen with
    // no user action at all, because the actual trigger and its effect were separated in time.
    assert.equal(anyFrameIncludes(frames, 'Queued #1: /clear'), false);
    assert.ok(anyFrameIncludes(frames, 'Clear the session and start fresh?'), 'it asks at once');
  });
});

test('/clear asks first, and Enter on the default No leaves the session alone', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, restartCalls } = await setup({ dir });

    await submit(stdin, '/clear');
    await waitFor(() => anyFrameIncludes(frames, 'Clear the session and start fresh?'));
    stdin.write(ENTER);
    await waitFor(() => anyFrameIncludes(frames, 'Clear cancelled'));

    assert.deepEqual(restartCalls, []);
  });
});

test('/clear mid-turn, confirmed: aborts the turn, saves the session once, then restarts', async () => {
  await withTempDir(async (dir) => {
    const provider = new AbortAwareHangingProvider();
    const { stdin, frames, restartCalls, store } = await setup({ dir, provider });

    await submit(stdin, 'this will hang until aborted');
    await tick(50);
    assert.equal(provider.aborted, false);

    await submit(stdin, '/clear');
    await waitFor(() => anyFrameIncludes(frames, 'Clear the session and start fresh?'));
    assert.equal(provider.aborted, false, 'nothing is stopped until the user says Yes');
    stdin.write(DOWN); // No -> Yes
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => restartCalls.length > 0);

    // Real reported symptom the abort prevents: without it, the busy turn's still-arriving
    // delta/think events kept updating the live status bar's token count for however long it took
    // to settle on its own - all while this process was already mid-exit - so /clear during a
    // long think appeared to leave a large, growing count on screen instead of resetting to 0.
    assert.equal(provider.aborted, true);
    assert.deepEqual(restartCalls, [undefined]);

    // The unfinished turn was saved before the restart - and only once, although the aborted
    // turn's own autosave and /clear's save both ran on a session that had no id yet.
    // Wait for the first save to land (a fixed 100ms raced it under load - plan 0006 F5), then give a
    // duplicate the same 100ms to show up before checking there is exactly one.
    await waitFor(async () => (await store.readManifest()).length > 0);
    await tick(100);
    const sessions = await store.readManifest();
    assert.equal(sessions.length, 1);
    const saved = await store.load(sessions[0].id);
    assert.ok(JSON.stringify(saved).includes('this will hang until aborted'));
  });
});

test('while the model writes a tool call, the spinner says so and counts the characters, then goes back to Thinking (item 43)', async () => {
  await withTempDir(async (dir) => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    const provider: LLMProvider = {
      name: 'tool-progress-fake',
      async complete(request: CompletionRequest): Promise<CompletionResponse> {
        calls += 1;
        if (calls === 1) {
          request.onToolProgress?.('write_file', 4210);
          await gate;
          return { content: '', toolCalls: [{ id: 'c1', name: 'read_file', input: { path: 'nope.txt' } }], stopReason: 'tool_use' };
        }
        return { content: 'done', toolCalls: [], stopReason: 'end_turn' };
      },
    };
    const { stdin, frames } = await setup({ dir, provider });
    await submit(stdin, 'write the page');
    await waitFor(() => anyFrameIncludes(frames, 'Writing the write_file call... 4,210 characters'));
    release();
    await waitFor(() => anyFrameIncludes(frames, 'done'));
  });
});

test('Escape while thinking cancels the turn and restores its prompt to the input box', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir, provider: new AbortAwareHangingProvider() });

    await submit(stdin, 'this will hang until cancelled');
    await waitFor(() => anyFrameIncludes(frames, 'Thinking...'));
    assert.ok(anyFrameIncludes(frames, 'Thinking...'));

    stdin.write(ESCAPE);
    // Esc asks first now (No is the default); stopping takes an explicit Yes.
    await waitFor(() => anyFrameIncludes(frames, 'Stop now?'));
    await tick(150); // the dialog's key handler registers just after its first frame paints
    stdin.write(DOWN); // No -> Yes
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => anyFrameIncludes(frames, 'Cancelled'));

    const last = frames[frames.length - 1] ?? '';
    assert.equal(last.includes('Thinking...'), false);
    assert.equal(last.includes('Stop now?'), false, 'the check is gone once it has been answered');
    assert.ok(last.includes('this will hang until cancelled'));

    // Not just cosmetic text left sitting in the box - confirm the app is genuinely back to a
    // normal, resumable state by actually resubmitting it (Enter, no retyping needed) and
    // seeing a fresh turn start.
    const framesBeforeResubmit = frames.length;
    stdin.write(ENTER);
    await waitFor(() => frames.slice(framesBeforeResubmit).some((f) => f.includes('Thinking...')));
  });
});

// ---- Esc during a running turn asks "Stop now?" first (No by default) ----

// Settles only when the test calls release(): lets a test keep a turn running, then let it finish on cue.
class ReleasableProvider implements LLMProvider {
  readonly name = 'releasable-test';
  private release!: () => void;
  private gate: Promise<void>;
  constructor() {
    this.gate = new Promise((resolve) => {
      this.release = resolve;
    });
  }
  finish(): void {
    this.release();
  }
  async complete(_request: CompletionRequest): Promise<CompletionResponse> {
    await this.gate;
    return { content: 'finished normally', toolCalls: [], stopReason: 'end_turn' };
  }
}

test('Esc during a running turn opens a Stop now? check with No selected and the consequence spelled out next to Yes', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, lastFrame } = await setup({ dir, provider: new HangingProvider() });
    await submit(stdin, 'this keeps running');
    await waitFor(() => anyFrameIncludes(frames, 'Thinking...'));

    stdin.write(ESCAPE);
    await waitFor(() => (lastFrame() ?? '').includes('Stop now?'));
    const box = lastFrame() ?? '';
    assert.ok(/> No/.test(box), 'No is the selected default');
    assert.ok(/ Yes . this stops the current process/.test(box), 'Yes sits under No with its consequence beside it');
    assert.ok(box.indexOf('No') < box.indexOf('Yes'), 'Yes is underneath No');
    assert.equal(anyFrameIncludes(frames, 'Cancelled'), false, 'nothing has been stopped yet');
  });
});

test('Enter on the default No closes the check and the turn keeps running', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, lastFrame } = await setup({ dir, provider: new HangingProvider() });
    await submit(stdin, 'this keeps running');
    await waitFor(() => anyFrameIncludes(frames, 'Thinking...'));
    stdin.write(ESCAPE);
    await waitFor(() => (lastFrame() ?? '').includes('Stop now?'));
    await tick(150);

    stdin.write(ENTER); // No is the default
    await waitFor(() => !(lastFrame() ?? '').includes('Stop now?'));
    assert.ok((lastFrame() ?? '').includes('Thinking...'), 'still running');
    assert.equal(anyFrameIncludes(frames, 'Cancelled'), false);
  });
});

test('Esc inside the check closes it as a No - a second Esc never stops the turn', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, lastFrame } = await setup({ dir, provider: new HangingProvider() });
    await submit(stdin, 'this keeps running');
    await waitFor(() => anyFrameIncludes(frames, 'Thinking...'));
    stdin.write(ESCAPE);
    await waitFor(() => (lastFrame() ?? '').includes('Stop now?'));
    await tick(150);

    stdin.write(ESCAPE);
    await waitFor(() => !(lastFrame() ?? '').includes('Stop now?'));
    // Still running after the second Esc. Waited for, not ticked for: the repaint that drops the
    // "Stop now?" box and the one that brings "Thinking..." back are separate commits.
    await waitFor(() => (lastFrame() ?? '').includes('Thinking...'));
    assert.equal(anyFrameIncludes(frames, 'Cancelled'), false);
  });
});

test('the check closes itself if the turn finishes while it is open, and nothing is stopped', async () => {
  await withTempDir(async (dir) => {
    const provider = new ReleasableProvider();
    const { stdin, frames, lastFrame } = await setup({ dir, provider });
    await submit(stdin, 'finishes soon');
    await waitFor(() => anyFrameIncludes(frames, 'Thinking...'));
    stdin.write(ESCAPE);
    await waitFor(() => (lastFrame() ?? '').includes('Stop now?'));

    provider.finish();
    await waitFor(() => anyFrameIncludes(frames, 'finished normally'));
    await waitFor(() => !(lastFrame() ?? '').includes('Stop now?'));
    assert.equal(anyFrameIncludes(frames, 'Cancelled'), false);
  });
});

test('Esc once the think block has ended (final answer streaming) stops at once, no Stop now? check', async () => {
  await withTempDir(async (dir) => {
    const provider = new ThinkThenHangingTextProvider();
    const { stdin, frames, lastFrame } = await setup({ dir, provider });

    await submit(stdin, 'explain it');
    await waitFor(() => anyFrameIncludes(frames, '[think]') && anyFrameIncludes(frames, 'reasoning about it'));

    provider.resume();
    await waitFor(() => anyFrameIncludes(frames, 'the final answer'));

    stdin.write(ESCAPE);
    await tick(200);
    assert.equal((lastFrame() ?? '').includes('Stop now?'), false, 'no confirmation once thinking has ended');
    await waitFor(() => anyFrameIncludes(frames, 'Cancelled'));
  });
});

test('Esc with nothing running does nothing - no check appears', async () => {
  await withTempDir(async (dir) => {
    const { stdin, lastFrame } = await setup({ dir });
    stdin.write(ESCAPE);
    await tick(400);
    assert.equal((lastFrame() ?? '').includes('Stop now?'), false);
  });
});

test('a turn with many tool calls collapses the display past the cap, but logs every event in full', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, runLogger } = await setup({ dir, provider: new ManyToolCallsProvider(15) });

    await submit(stdin, 'explore the codebase');
    // Polling, not a fixed delay - 15 rounds of tool_call/tool_result each trigger their own
    // render, and React 19 + Ink 7 settles each one measurably slower than the previous stack
    // did under node:test, so a fixed guess isn't reliable for a turn this long.
    await waitFor(() => anyFrameIncludes(frames, 'done scanning'));

    assert.ok(anyFrameIncludes(frames, '[scan] '));
    assert.ok(anyFrameIncludes(frames, 'collapsed'));
    assert.ok(anyFrameIncludes(frames, 'done scanning'));

    await waitFor(() => Boolean(runLogger.getFilePath())); // the log file is created lazily by a fire-and-forget write
    const logPath = runLogger.getFilePath();
    assert.ok(logPath);
    // Poll for all 32 lines to actually be on disk, not just read once - runLogger.log() is
    // fire-and-forget (App.tsx never awaits it), so the UI showing "done scanning" only means
    // the last event's *render* committed, not that its log write has necessarily landed yet.
    const parsed = await waitForLogRows(logPath as string, (rows) => rows.length >= 32);
    // 15 rounds x (tool_call + tool_result) = 30, plus 1 final "text" event carrying the
    // answer = 31 raw AgentEvents, all of them logged regardless of what got collapsed on
    // screen - the cap only affects what's displayed, never what's logged. Plus 1 more: the
    // [scan] collapse itself is now also a distinct, findable log entry (not just implicit in
    // the raw event count), logged once per turn, not once per collapsed event.
    assert.equal(parsed.length, 32);
    assert.ok(parsed.every((e) => e.ts));
    const scanEntry = parsed.find((e) => e.tag === 'scan-collapse');
    assert.ok(scanEntry);
    assert.equal(scanEntry.type, 'system');
    assert.equal(scanEntry.sub_type, 'info');
    // 15 rounds x 2 events (tool_call + tool_result) = 30 tool events total, cap is 10, so 20 over.
    assert.equal(scanEntry.collapsedCount, 20);
    assert.equal(scanEntry.toolEventTotal, 30);
  });
});

test('a real turn writes a separate <timestamp>.FULLCONTEXT.jsonl with the full request/response and tool events', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, runLogger, fullContextLogger } = await setup({ dir });

    await submit(stdin, 'read something please');
    await waitFor(() => anyFrameIncludes(frames, 'canned mock response'));

    // Both loggers' own ensureFile() is itself async (an awaited mkdir before filePath is set) -
    // fire-and-forget from App.tsx same as every other runLogger.log() call, so the file/path
    // existing is not guaranteed the instant the render committed. Poll for both paths first.
    let plainPath: string | undefined;
    let fullPath: string | undefined;
    await waitFor(() => {
      plainPath = runLogger.getFilePath();
      fullPath = fullContextLogger.getFilePath();
      return plainPath !== undefined && fullPath !== undefined;
    });
    // Same directory/timestamp convention, distinct file - never collides with runLogger's own.
    assert.notEqual(fullPath, plainPath);
    assert.ok((fullPath as string).endsWith('.FULLCONTEXT.jsonl'));

    // Wait for every kind of row asserted below, not just the first: the logger drains on a timer,
    // so the tool_result can land in a later batch than the provider_call (plan 0006 F5 - this was
    // the "reads the run log mid-append" flake, R12 a1).
    const parsed = await waitForLogRows(
      fullPath as string,
      (rows) =>
        rows.some((row) => row.type === 'provider_call') &&
        rows.some((row) => row.event?.type === 'tool_call') &&
        rows.some((row) => row.event?.type === 'tool_result'),
    );

    const providerCalls = parsed.filter((e) => e.type === 'provider_call');
    assert.ok(providerCalls.length > 0);
    // The actual wire-level payload - request messages/tools and the full raw response, not just
    // a reference to it.
    assert.ok(Array.isArray(providerCalls[0].request.messages));
    assert.ok(Array.isArray(providerCalls[0].request.tools));
    assert.ok('content' in providerCalls[0].response);
    assert.ok('stopReason' in providerCalls[0].response);

    // Tool calls/results also land here (MockProvider always calls a tool on its first round) -
    // not just provider round-trips, matching "everything" rather than half the picture.
    assert.ok(parsed.some((e) => e.event?.type === 'tool_call'));
    assert.ok(parsed.some((e) => e.event?.type === 'tool_result'));
  });
});

test('a <think> block is logged as its own event, kept out of the final answer, and never leaks raw tags', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, loop, runLogger } = await setup({ dir, provider: new ThinkingWithToolProvider() });

    await submit(stdin, 'what is 2+2?');
    await waitFor(() => anyFrameIncludes(frames, 'The answer is 4.'));

    // (Whether '[think]' paints in a LIVE frame is not asserted here: with an instant, non-streaming
    // provider the live line is added and cleared inside one render batch and may never be drawn -
    // a race, not a behavior. The live label is covered deterministically by the streaming-think
    // test below, which pauses the provider mid-turn.)
    // The final answer committed to permanent scrollback must be the clean text only - no raw
    // <think> tags leaking through anywhere.
    assert.ok(anyFrameIncludes(frames, 'The answer is 4.'));
    assert.ok(!anyFrameIncludes(frames, '<think>'));

    // Only type/sub_type checked for the tool-call/result pair - their exact content (the
    // read_file error text for a nonexistent path) isn't what this test is about. The 3rd entry
    // is the empty-content `response` AgentLoop.run() still logs for the first (tool-use)
    // provider call, same as any tool-call-only turn - see contextEntry.test.ts's own coverage
    // of that.
    assert.deepEqual(
      loop.getEntries().map((e) => ({ type: e.type, sub_type: e.sub_type })),
      [
        { type: 'user', sub_type: 'input' },
        { type: 'user', sub_type: 'note' }, // the mode note (plan 0006 A5)
        { type: 'ai', sub_type: 'think' },
        { type: 'ai', sub_type: 'response' },
        { type: 'ai', sub_type: 'toolcall' },
        { type: 'ai', sub_type: 'toolcallresponse' },
        { type: 'ai', sub_type: 'response' },
      ],
    );
    assert.equal(loop.getEntries()[2].content, 'let me check the file first');
    assert.equal(loop.getEntries()[6].content, 'The answer is 4.');

    await waitFor(() => Boolean(runLogger.getFilePath())); // the log file is created lazily by a fire-and-forget write
    const logPath = runLogger.getFilePath();
    assert.ok(logPath);
    const rows = await waitForLogRows(logPath as string, (logged) => logged.length >= 4);
    const events = rows.map((row) => row.event);
    assert.ok(events.some((e) => e.type === 'think' && e.text === 'let me check the file first'));
    assert.ok(events.some((e) => e.type === 'text' && e.text === 'The answer is 4.'));
  });
});

test('a live-streaming think chunk shows "[think] " the instant reasoning starts, before the turn completes', async () => {
  await withTempDir(async (dir) => {
    const provider = new StreamingThinkProvider();
    const { stdin, lastFrame } = await setup({ dir, provider });

    await submit(stdin, 'what is 2+2?');
    // The turn is deliberately still in flight here (provider is paused mid-stream) - this is the
    // real behavior being fixed: previously nothing distinguished a live reasoning chunk from a
    // live answer chunk, so this label never appeared until after the fact (see the ThinkingWithToolProvider
    // test above, which only ever exercises the non-streamed fallback path).
    await waitFor(() => (lastFrame() ?? '').includes('[think]') && (lastFrame() ?? '').includes('reasoning about it'));

    // The real answer hasn't streamed in yet - it's still paused - so it must not appear yet.
    assert.equal((lastFrame() ?? '').includes('the final answer'), false);

    provider.resume();
    await waitFor(() => (lastFrame() ?? '').includes('the final answer'));
    // Once the answer starts, it's on its own line, not run on from the reasoning text.
    assert.equal((lastFrame() ?? '').includes('reasoning about itthe final answer'), false);
  });
});

test('many rapid streamed chunks in one response coalesce correctly, not dropped or corrupted', async () => {
  // Regression test for the real O(n²) render-cost bug found via direct reproduction, 2026-09-30:
  // dispatching a full React re-render (plus a whole-frame terminal repaint) for every single raw
  // streamed chunk made one very long response take minutes of pure CPU time, starving the
  // garbage collector and crashing the process outright (a real captured
  // "JavaScript heap out of memory" - not a display bug at all, despite reading like one). Fixed
  // by buffering deltas and flushing at a bounded rate instead of once per chunk - this proves the
  // buffering itself doesn't drop or corrupt content under the most demanding case (many chunks in
  // one tight synchronous burst, not spread out like real token pacing).
  await withTempDir(async (dir) => {
    const { stdin, lastFrame } = await setup({ dir, provider: new RapidChunkProvider() });
    await submit(stdin, 'go');
    await waitFor(() => (lastFrame() ?? '').includes('the quick brown fox jumps over the lazy dog'));
  });
});

test('typing "/" opens a command palette listing every command, alphabetically ascending', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir });

    await type(stdin, '/');
    await waitFor(() => anyFrameIncludes(frames, '/clear'));

    assert.ok(anyFrameIncludes(frames, '/clear'));
    assert.ok(anyFrameIncludes(frames, '/resume'));
    // /clear must appear before /resume in the same frame - alphabetical order.
    const frame = frames.find((f) => f.includes('/clear') && f.includes('/resume'));
    assert.ok(frame);
    assert.ok(frame.indexOf('/clear') < frame.indexOf('/resume'));
  });
});

test('the command palette narrows as more is typed', async () => {
  await withTempDir(async (dir) => {
    const { stdin, lastFrame } = await setup({ dir });

    // Typed one character at a time, so the palette necessarily passes through its full,
    // unfiltered state right after "/" before "c" narrows it - only the CURRENT frame reflects
    // the final, narrowed state; the cumulative frame log would still contain that wider state.
    // InputBox reports its live value to App via an onChange effect (not synchronously), so
    // narrowing the palette costs one extra render cycle after the keystroke - waitFor polls
    // until that's actually settled instead of gambling on a fixed delay.
    await type(stdin, '/c');
    // Not "/mode" - App.tsx's always-visible "Mode: Manual (/mode or Tab)" status line
    // contains that substring regardless of the palette, so it would never disappear. "/set" has
    // one: the splash's "My name is Glitch (/set-AIName to rename)", so that one is skipped.
    const paletteSet = /\/set(?!-AIName to rename)/;
    await waitFor(() => !paletteSet.test(lastFrame() ?? ''));

    const frame = lastFrame() ?? '';
    assert.ok(frame.includes('/clear'));
    assert.ok(frame.includes('/context'));
    assert.equal(paletteSet.test(frame), false);
    // A bare substring check for "/resume" would false-positive here - /clear's own
    // description literally says "...still resumable via /resume)." Check for the actual
    // list-entry pattern (name immediately followed by the palette's " — " separator) instead.
    assert.equal(frame.includes('/resume —'), false);
  });
});

test('Enter in the command palette selects and submits the highlighted command, clearing the input', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, restartCalls } = await setup({ dir });

    // "/cl" uniquely matches /clear (not /context/ctx) - Enter should submit it directly.
    await type(stdin, '/cl');
    await waitFor(() => anyFrameIncludes(frames, '/clear'));
    stdin.write(ENTER);

    // Submitted: /clear's confirmation is up, and nothing restarts until it is answered.
    await waitFor(() => anyFrameIncludes(frames, 'Clear the session and start fresh?'));
    assert.deepEqual(restartCalls, []);
  });
});

test('the command palette respects arrow-key navigation instead of falling through to input history', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, lastFrame } = await setup({ dir });

    // /c matches /clear, /colorview, /commit, /compact, /config, /context, /copy, alphabetically (#6
    // added /config, /colorview arrived 2026-10-11, /compact and /commit 2026-11-02) - five Downs move
    // off /clear, past the four in between, onto /context.
    await type(stdin, '/c');
    await waitFor(() => anyFrameIncludes(frames, '/context'));
    // The palette's content becoming visible and its own useInput actually finishing
    // subscription are two different moments (the same "effect registers asynchronously after
    // render" gap InputBox's own tests already account for) - a fixed buffer here, not another
    // waitFor, since there's no visible signal for "input-ready" to poll on.
    await tick(150);
    stdin.write(DOWN);
    await waitFor(() => (lastFrame() ?? '').includes('> /colorview'));
    stdin.write(DOWN);
    await waitFor(() => (lastFrame() ?? '').includes('> /commit'));
    stdin.write(DOWN);
    await waitFor(() => (lastFrame() ?? '').includes('> /compact'));
    stdin.write(DOWN);
    await waitFor(() => (lastFrame() ?? '').includes('> /config'));
    stdin.write(DOWN);
    // Poll for the second DOWN to actually land (selection marker moved onto /context) rather
    // than a fixed delay before ENTER - React 19 + Ink 7's scheduling settles a keypress into a
    // committed state update measurably slower than the previous stack did under node:test
    // specifically, and by how much varies per interaction, so a fixed guess isn't reliable here.
    await waitFor(() => (lastFrame() ?? '').includes('> /context'));
    stdin.write(ENTER);
    await waitFor(() => anyFrameIncludes(frames, 'Session usage')); // /context's own output
  });
});

test('Escape dismisses the command palette without submitting, and typing again reopens it', async () => {
  await withTempDir(async (dir) => {
    const { stdin, lastFrame } = await setup({ dir });

    await type(stdin, '/c');
    await waitFor(() => (lastFrame() ?? '').includes('/context'));
    stdin.write(ESCAPE);
    await waitFor(() => !(lastFrame() ?? '').includes('/context'));
    // Static-committed history is cumulative across frames, so a "did it ever appear" check
    // isn't the right tool for "is it showing right now" - only the current frame answers that.
    assert.equal(lastFrame()?.includes('/context'), false);

    await type(stdin, 'l');
    await waitFor(() => (lastFrame() ?? '').includes('/clear'));
    assert.ok(lastFrame()?.includes('/clear'));
  });
});

test('/debug (L3) before any request says there is nothing to show yet, without a model call', async () => {
  await withTempDir(async (dir) => {
    // projectRoot = the temp dir, so it reads that empty logs folder - not ~/.o4c/logs, which has real ones.
    const { stdin, frames } = await setup({ dir, projectRoot: dir });

    await submit(stdin, '/debug');
    await waitFor(() => anyFrameIncludes(frames, 'No request has been sent yet'));
    assert.equal(anyFrameIncludes(frames, 'Unknown command: /debug'), false);
  });
});

test('an unrecognized slash command gives clear feedback instead of being sent to the model', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir });

    await submit(stdin, '/nonexistent');
    await waitFor(() => anyFrameIncludes(frames, 'Unknown command: /nonexistent'));

    assert.ok(anyFrameIncludes(frames, 'Unknown command: /nonexistent'));
  });
});

test('a real Unix-path-shaped message is NOT mistaken for a command', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, loop } = await setup({ dir });

    await submit(stdin, '/usr/local/bin/node --version');
    await tick(100);

    assert.equal(anyFrameIncludes(frames, 'Unknown command'), false);
    // It should have gone to the model instead - MockProvider's canned response text appears.
    assert.ok(anyFrameIncludes(frames, 'mock'));
    assert.ok(loop.getMessages().length > 0);
  });
});

test('/context shows a zero-usage breakdown before any real turn has run', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir });

    await submit(stdin, '/context');
    await waitFor(() => anyFrameIncludes(frames, 'Session usage'));

    assert.ok(anyFrameIncludes(frames, 'Session usage'));
    assert.ok(anyFrameIncludes(frames, 'Requests sent: 0'));
  });
});

test('/context reflects real usage after a turn has run', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir });

    await submit(stdin, 'do something');
    await tick(100);
    await submit(stdin, '/ctx');
    await waitFor(() => anyFrameIncludes(frames, 'Requests sent: 2'));

    assert.ok(anyFrameIncludes(frames, 'Requests sent: 2')); // MockProvider: tool call, then final
  });
});

test('/keyboard shows the keybinding table without ever touching conversation history', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, loop } = await setup({ dir });

    await submit(stdin, '/keyboard');
    await waitFor(() => anyFrameIncludes(frames, 'Ctrl+J'));

    assert.ok(anyFrameIncludes(frames, 'Ctrl+J'));
    assert.ok(anyFrameIncludes(frames, 'Kitty terminals only'));
    // Local/display-only, like /context - no loop.run() call means no LLM request and nothing
    // added to history, so this is never sent to the model or persisted as part of the session.
    assert.equal(loop.getMessages().length, 0);
    assert.equal(loop.getUsage().requestCount, 0);
  });
});

test('/keyboard <os> shows that OS\'s notes, still without touching conversation history', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, loop } = await setup({ dir });

    await submit(stdin, '/keyboard windows');
    await waitFor(() => anyFrameIncludes(frames, 'Windows keyboard notes'));

    assert.ok(anyFrameIncludes(frames, 'Windows keyboard notes'));
    assert.ok(anyFrameIncludes(frames, 'AltGr'));
    assert.equal(loop.getMessages().length, 0);
    assert.equal(loop.getUsage().requestCount, 0);
  });
});

test('/keyboard- opens a picker of the per-OS commands, below the input box', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir });

    await type(stdin, '/keyboard-');
    await waitFor(() => anyFrameIncludes(frames, '/keyboard commands'));

    assert.ok(anyFrameIncludes(frames, '/keyboard-windows'));
    assert.ok(anyFrameIncludes(frames, '/keyboard-mac'));
    assert.ok(anyFrameIncludes(frames, '/keyboard-linux'));
  });
});

test('/keyboard-mac shows the macOS notes whatever this machine is', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, loop } = await setup({ dir, os: 'windows' });

    await submit(stdin, '/keyboard-mac');
    await waitFor(() => anyFrameIncludes(frames, 'macOS keyboard notes'));

    assert.ok(anyFrameIncludes(frames, 'macOS keyboard notes'), 'the asked-for OS wins over the detected one');
    // Display-only, like every other /keyboard form.
    assert.equal(loop.getMessages().length, 0);
    assert.equal(loop.getUsage().requestCount, 0);
  });
});

test('bare /keyboard answers for the OS detected at startup, not a re-derived one', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir, os: 'linux' });

    await submit(stdin, '/keyboard');
    await waitFor(() => anyFrameIncludes(frames, 'Linux keyboard notes'));

    assert.ok(anyFrameIncludes(frames, 'Linux keyboard notes'), 'the startup OS decides the table');
  });
});

test('the per-OS keyboard commands stay out of the main "/" palette', async () => {
  await withTempDir(async (dir) => {
    const { stdin, lastFrame } = await setup({ dir });

    // The bare "/" palette lists every non-hidden command. Hidden family members are reachable
    // from their own dropdown and by typing their exact name, never by flooding this list - the
    // same rule every /set-* and /config-* follows.
    // '/k' rather than a bare '/': the full list is now longer than the palette's window, so
    // /keyboard can sit below its fold - the rule under test is about hidden rows, not the fold.
    await type(stdin, '/k');
    await waitFor(() => (lastFrame() ?? '').includes('/keyboard'));

    const frame = lastFrame() ?? '';
    assert.equal(frame.includes('/keyboard-windows'), false);
    assert.equal(frame.includes('/keyboard-bindings'), false);
  });
});

test('/keyboard shows the table for this system', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, loop } = await setup({ dir, os: 'windows' });

    await submit(stdin, '/keyboard');
    await waitFor(() => anyFrameIncludes(frames, 'Windows keyboard notes'));

    assert.ok(anyFrameIncludes(frames, 'Windows keyboard notes'));
    assert.equal(loop.getMessages().length, 0, 'display-only, like every other form');
  });
});

test('/keyboard takes the same OS argument the old name did', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir, os: 'windows' });

    await submit(stdin, '/keyboard linux');
    await waitFor(() => anyFrameIncludes(frames, 'Linux keyboard notes'));

    assert.ok(anyFrameIncludes(frames, 'Linux keyboard notes'));
  });
});

test('a partial name that can only be one family opens that family dropdown', async () => {
  await withTempDir(async (dir) => {
    const { stdin, lastFrame } = await setup({ dir });

    // "/keyb" matches nothing but /keyboard, so there is no point showing a one-row palette and
    // swapping to the family list a few keystrokes later.
    await type(stdin, '/keyb');
    await waitFor(() => (lastFrame() ?? '').includes('/keyboard commands'));

    const frame = lastFrame() ?? '';
    assert.ok(frame.includes('/keyboard-windows'));
    assert.ok(frame.includes('/keyboard-linux'));
  });
});

test('a partial name that could still be several commands keeps the ordinary palette', async () => {
  await withTempDir(async (dir) => {
    const { stdin, lastFrame } = await setup({ dir });

    // "/c" could become /clear, /config or /context - no family can be assumed yet.
    await type(stdin, '/c');
    await waitFor(() => (lastFrame() ?? '').includes('/clear'));

    const frame = lastFrame() ?? '';
    assert.equal(frame.includes('/config commands'), false, 'no family dropdown while ambiguous');
    assert.ok(frame.includes('/context'), 'the palette still lists the alternatives');
  });
});

test('family rows below the first are alphabetical, with the bare command pinned on top', async () => {
  await withTempDir(async (dir) => {
    const { stdin, lastFrame } = await setup({ dir });

    await type(stdin, '/set');
    await waitFor(() => (lastFrame() ?? '').includes('/set commands'));
    await tick(60);

    const frame = lastFrame() ?? '';
    const order = ['/set', '/set-global-sessionsToSave', '/set-global-sessionview', '/set-local-sessionsToSave'];
    let at = -1;
    for (const name of order) {
      const next = frame.indexOf(`${name} `);
      assert.ok(next > at, `${name} must come after the row before it (registry order is not alphabetical)`);
      at = next;
    }
  });
});

test('a command run from the dropdown is recalled by the up arrow', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, lastFrame } = await setup({ dir });

    // Chosen from the list rather than typed, so it never passes through InputBox's Enter path.
    await type(stdin, '/keyb');
    await waitFor(() => (lastFrame() ?? '').includes('/keyboard commands'));
    await tick(60);
    stdin.write(ENTER);
    await waitFor(() => anyFrameIncludes(frames, 'keyboard notes'));

    // The box is empty again; ↑ must bring the command back.
    stdin.write(UP);
    await waitFor(() => (lastFrame() ?? '').includes('> /keyboard'));
    assert.ok((lastFrame() ?? '').includes('/keyboard'), 'the command just run must be in the history');
  });
});

test('/keyboard on its own opens the family dropdown, with itself as the first row', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, lastFrame } = await setup({ dir });

    await type(stdin, '/keyboard');
    await waitFor(() => anyFrameIncludes(frames, '/keyboard commands'));

    // The bare name is enough - the '-' is not required to see the family, and the bare command
    // heads the list so Enter on open runs it without touching the arrow keys.
    const frame = lastFrame() ?? '';
    assert.ok(frame.includes('/keyboard-windows'));
    assert.ok(frame.includes('/keyboard-mac'));
    assert.ok(frame.includes('/keyboard-linux'));
  });
});

test('/keyboard- opens one dropdown holding /keyboard and every per-OS variant', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, lastFrame } = await setup({ dir });

    await type(stdin, '/keyboard-');
    await waitFor(() => anyFrameIncludes(frames, '/keyboard commands'));

    const frame = lastFrame() ?? '';
    for (const row of ['/keyboard-windows', '/keyboard-mac', '/keyboard-linux']) {
      assert.ok(frame.includes(row), `${row} must be offered`);
    }
    // The bare command earns a row in its own family's list - this system is one of the systems.
    assert.ok(frame.includes('/keyboard '), '/keyboard itself must be one of the rows');
  });
});

test('a narrower prefix drops the bare row and the non-matching variants', async () => {
  await withTempDir(async (dir) => {
    const { stdin, lastFrame } = await setup({ dir });

    await type(stdin, '/keyboard-m');
    await tick();

    // Asserted against the CURRENT frame, not every frame ever rendered: typing passes through
    // "/keyboard-" on the way here, so the wider list legitimately appeared a keystroke ago.
    const frame = lastFrame() ?? '';
    assert.ok(frame.includes('/keyboard-mac'));
    assert.equal(frame.includes('/keyboard-linux'), false, 'a narrowed prefix drops the rest');
  });
});

test('/keyboard <bogus> shows a usage error instead of guessing an OS', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, loop } = await setup({ dir });

    await submit(stdin, '/keyboard nonsense');
    await waitFor(() => anyFrameIncludes(frames, 'Usage: /keyboard [windows|mac|linux]'));

    assert.ok(anyFrameIncludes(frames, 'Usage: /keyboard [windows|mac|linux]'));
    assert.equal(loop.getMessages().length, 0);
    assert.equal(loop.getUsage().requestCount, 0);
  });
});

test('/help lists every command with its description, and logs itself under [info]', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, loop, runLogger } = await setup({ dir });

    await submit(stdin, '/help');
    await waitFor(() => anyFrameIncludes(frames, 'Available commands:'));

    assert.ok(anyFrameIncludes(frames, 'Available commands:'));
    assert.ok(anyFrameIncludes(frames, '/mode'));
    assert.ok(anyFrameIncludes(frames, '/keyboard'));
    assert.ok(anyFrameIncludes(frames, 'Use /help-<command> for more detail'));
    assert.equal(loop.getMessages().length, 0);
    assert.equal(loop.getUsage().requestCount, 0);

    await waitFor(() => Boolean(runLogger.getFilePath())); // the log file is created lazily by a fire-and-forget write
    const logPath = runLogger.getFilePath();
    assert.ok(logPath);
    const parsed = await waitForLogRows(logPath as string, (rows) => rows.length >= 1);
    assert.ok(parsed.some((e) => e.type === 'system' && e.sub_type === 'info' && e.command === '/help'));
  });
});

test('/help-mode explains what /mode does and breaks down all five modes', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, loop } = await setup({ dir });

    await submit(stdin, '/help-mode');
    await waitFor(() => anyFrameIncludes(frames, '/mode —'));

    assert.ok(anyFrameIncludes(frames, '/mode —'));
    assert.ok(anyFrameIncludes(frames, 'Modes:'));
    assert.ok(anyFrameIncludes(frames, 'Manual —'));
    assert.ok(anyFrameIncludes(frames, 'Ultra-Plan —'));
    assert.equal(loop.getMessages().length, 0);
  });
});

test('/help-<hidden command> still works by exact name, e.g. /help-set-sessionname', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir });

    await submit(stdin, '/help-set-sessionname');
    await waitFor(() => anyFrameIncludes(frames, '/set-sessionname —'));

    assert.ok(anyFrameIncludes(frames, '/set-sessionname —'));
    assert.ok(anyFrameIncludes(frames, 'Rename the current session'));
  });
});

test('/help-<unknown> shows an error instead of a blank or crashed response', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir });

    await submit(stdin, '/help-bogus');
    await waitFor(() => anyFrameIncludes(frames, 'No such command: /bogus'));

    assert.ok(anyFrameIncludes(frames, 'No such command: /bogus'));
    assert.ok(anyFrameIncludes(frames, 'Try /help for the full list'));
  });
});

test('a real turn autosaves the session, and /clear hands off to a restart with no resumeId', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, store, restartCalls } = await setup({ dir });

    await submit(stdin, 'first session message');

    // The autosave itself is a real async write to disk, after the turn finishes - a fixed tick
    // raced it under load (confirmed: this test failed asserting manifest length 0 !== 1 on a
    // slow run). Poll for the real manifest entry instead.
    await waitFor(async () => (await store.readManifest()).length === 1);
    const manifestAfterFirst = await store.readManifest();
    const firstId = manifestAfterFirst[0].id;

    await submit(stdin, '/clear');
    await waitFor(() => anyFrameIncludes(frames, 'Clear the session and start fresh?'));
    stdin.write(DOWN); // No -> Yes
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => restartCalls.length > 0);

    // No resumeId - the freshly spawned process starts blank, with a brand-new session id on its
    // next autosave, rather than overwriting this one.
    assert.deepEqual(restartCalls, [undefined]);
    // The pre-clear session must still be on disk and resumable.
    const manifestAfterClear = await store.readManifest();
    assert.ok(manifestAfterClear.some((m) => m.id === firstId));
  });
});

test('the first autosave uses the session id decided at startup, so the history store and the session file agree', async () => {
  await withTempDir(async (dir) => {
    const { stdin, store } = await setup({ dir, sessionId: 'planned-at-startup' });

    await submit(stdin, 'first session message');

    await waitFor(async () => (await store.readManifest()).length === 1);
    assert.equal((await store.readManifest())[0].id, 'planned-at-startup');
    const saved = await store.load('planned-at-startup');
    assert.ok(saved?.entries.every((e) => e.session_id === 'planned-at-startup'));
  });
});

test('/resume with no saved sessions says so instead of showing an empty picker', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir });

    await submit(stdin, '/resume');
    await waitFor(() => anyFrameIncludes(frames, 'No saved sessions to resume'));

    assert.ok(anyFrameIncludes(frames, 'No saved sessions to resume'));
  });
});

test('/resume shows a picker; Enter on the default (newest) selection hands off to a restart with that session\'s id', async () => {
  await withTempDir(async (dir) => {
    // Seed two sessions directly via the store, independent of the running App instance.
    const seedStore = new SessionStore(dir);
    const olderId = await seedStore.save([userInputEntry('older session')]);
    await tick(100); // ensure a distinct updatedAt so ordering is unambiguous
    const newerId = await seedStore.save([userInputEntry('newer session')]);

    const { stdin, frames, restartCalls } = await setup({ dir });

    await submit(stdin, '/resume');
    await waitFor(() => anyFrameIncludes(frames, 'Resume a session'));
    assert.ok(anyFrameIncludes(frames, 'older session'));
    assert.ok(anyFrameIncludes(frames, 'newer session'));

    await tick(100); // the picker's key handler registers just after its first frame paints
    stdin.write(ENTER); // default selection is index 0 = newest
    await waitFor(() => restartCalls.length > 0);

    // The new process (spawned with --resume <newerId>) is what actually loads and displays
    // that session, and autosaves back into it - see the "launched with an initialSession" test
    // below for that side, which this process hands off to instead of doing in-place.
    assert.deepEqual(restartCalls, [newerId]);
    assert.notEqual(newerId, olderId);
  });
});

test('/resume bypasses the FIFO queue while a turn is busy: the picker opens immediately and Enter hands off to a restart', async () => {
  await withTempDir(async (dir) => {
    const seedStore = new SessionStore(dir);
    const savedId = await seedStore.save([userInputEntry('an earlier saved session')]);

    const { stdin, frames, restartCalls } = await setup({ dir, provider: new HangingProvider() });

    // A turn that never settles keeps isProcessing true, the state /resume used to silently queue in.
    await submit(stdin, 'this will hang forever');
    await tick(50);

    await submit(stdin, '/resume');
    await waitFor(() => anyFrameIncludes(frames, 'Resume a session'));
    assert.equal(anyFrameIncludes(frames, 'Queued #1: /resume'), false);
    assert.ok(anyFrameIncludes(frames, 'an earlier saved session'));

    await tick(100); // the picker's key handler registers just after its first frame paints
    stdin.write(ENTER);
    await waitFor(() => restartCalls.length > 0);
    assert.deepEqual(restartCalls, [savedId]);
  });
});

test('cancelling the /resume picker mid-turn leaves the running turn alone and does not restart', async () => {
  await withTempDir(async (dir) => {
    const seedStore = new SessionStore(dir);
    await seedStore.save([userInputEntry('an earlier saved session')]);

    const { stdin, frames, restartCalls } = await setup({ dir, provider: new HangingProvider() });
    await submit(stdin, 'this will hang forever');
    await tick(50);

    await submit(stdin, '/resume');
    await waitFor(() => anyFrameIncludes(frames, 'Resume a session'));
    await tick(100); // the picker's key handler registers just after its first frame paints
    stdin.write(ESCAPE); // Escape cancels the picker
    await waitFor(() => anyFrameIncludes(frames, 'Resume cancelled.'));

    assert.deepEqual(restartCalls, []);
  });
});

test('launched with an initialSession (as a /resume restart handoff would be), the resumed conversation reappears on screen and a later turn autosaves back into the same session id', async () => {
  await withTempDir(async (dir) => {
    const seedStore = new SessionStore(dir);
    const id = await seedStore.save([
      userInputEntry('what does this project do'),
      aiResponseEntry('it is a CLI coding harness'),
    ]);
    const data = await seedStore.load(id);
    assert.ok(data);

    const { stdin, frames, loop, store } = await setup({
      dir,
      initialSession: { id: data!.id, title: data!.title, messages: toWireMessages(data!.entries) },
    });

    assert.deepEqual(loop.getMessages(), []); // loadMessages() happens in cli.ts, before App mounts
    // The prior conversation must be visible on screen from the very first frame, not just
    // sitting in the loop's memory.
    assert.ok(anyFrameIncludes(frames, 'what does this project do'));
    assert.ok(anyFrameIncludes(frames, 'it is a CLI coding harness'));

    // A subsequent turn must autosave back into the resumed session's id, not create a new one.
    await submit(stdin, 'continuing the resumed session');
    await waitFor(async () => ((await store.readManifest()).find((m) => m.id === id)?.messageCount ?? 0) > 2, 6000);

    const manifest = await store.readManifest();
    assert.equal(manifest.length, 1);
    const resumed = manifest.find((m) => m.id === id);
    assert.ok(resumed);
    assert.ok(resumed.messageCount > 2);
  });
});

test('while a turn is running the live frame repaints about half as often as before (spinner 4 fps + clock, no blink)', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir, provider: new HangingProvider() });
    await submit(stdin, 'this will hang forever');
    await tick(300); // let the turn start and the spinner mount
    const before = frames.length;
    await tick(2000);
    const repaints = frames.length - before;
    // Measured: the old rates (80 ms spinner + 530 ms blink + 1 s clock) gave 20 in 2 s here; now 9-10.
    assert.ok(repaints < 15, `expected under 15 repaints in 2 s, saw ${repaints}`);
    assert.ok(repaints >= 4, `the spinner should still be animating, saw ${repaints}`);
  });
});

test('with reloadAfterTurn, a turn that thought and used a tool saves and then hands off to a reload of the same session, carrying the mode', async () => {
  await withTempDir(async (dir) => {
    const { stdin, store, restartCalls, restartModes } = await setup({
      dir,
      provider: new ThinkingWithToolProvider(),
      reloadAfterTurn: true,
      initialMode: 'auto',
    });
    await submit(stdin, 'what is 2+2?');
    await waitFor(() => restartCalls.length > 0, 6000);
    const manifest = await store.readManifest();
    assert.equal(manifest.length, 1);
    assert.deepEqual(restartCalls, [manifest[0].id]); // reloads exactly the session it just saved
    assert.deepEqual(restartModes, ['auto']); // and keeps the mode instead of dropping to Manual
  });
});

test('a plain reply (no reasoning, no tools) never triggers a reload, even with reloadAfterTurn on', async () => {
  await withTempDir(async (dir) => {
    // MockProvider always calls a tool first, so use a provider that really does just reply.
    const plain: LLMProvider = {
      name: 'plain-reply-test',
      async complete(): Promise<CompletionResponse> {
        return { content: 'just chatting, no tools', toolCalls: [], stopReason: 'end_turn' };
      },
    };
    const { stdin, frames, restartCalls } = await setup({ dir, provider: plain, reloadAfterTurn: true });
    await submit(stdin, 'hello there');
    await waitFor(() => anyFrameIncludes(frames, 'just chatting, no tools'));
    await tick(400);
    assert.deepEqual(restartCalls, []);
  });
});

test('without reloadAfterTurn (the default) a thinking, tool-using turn never reloads', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, restartCalls } = await setup({ dir, provider: new ThinkingWithToolProvider() });
    await submit(stdin, 'what is 2+2?');
    await waitFor(() => anyFrameIncludes(frames, 'The answer is 4.'));
    await tick(400);
    assert.deepEqual(restartCalls, []);
  });
});

test('the app starts in the mode it was launched with (a reload must not drop Auto back to Manual)', async () => {
  await withTempDir(async (dir) => {
    const { lastFrame } = await setup({ dir, initialMode: 'auto' });
    assert.ok((lastFrame() ?? '').includes('Mode: Auto'));
  });
});

test('in the repainted history a [think] / [tool] line has a blank row above it, not glued to the line before', async () => {
  await withTempDir(async (dir) => {
    const seedStore = new SessionStore(dir);
    const seeded: ContextEntry[] = [
      userInputEntry('build the thing'),
      aiThinkEntry('weigh the options first'),
      aiResponseEntry('some narration before the tool'),
      aiThinkEntry('a second thought'),
      aiToolCallEntry({ id: 'c0', name: 'read_file', input: { path: 'f' } }, false),
      aiToolCallResponseEntry('c0', 'contents', false),
      aiResponseEntry('the thing is built'),
    ];
    const id = await seedStore.save(seeded);
    const data = await seedStore.load(id);
    assert.ok(data);
    const { frames } = await setup({
      dir,
      initialSession: { id: data!.id, title: data!.title, messages: toWireMessages(data!.entries), entries: data!.entries },
    });
    await waitFor(() => anyFrameIncludes(frames, '[tool] read_file'));
    const frame = frames.find((f) => f.includes('[tool] read_file') && f.includes('weigh the options'))!;
    const rows = frame.split('\n').map((r) => r.trim());
    // Each tag is its own row now, so a block reads: blank, tag, then the text it names.
    const taggedBlock = (content: string, tag: string) => {
      const at = rows.findIndex((r) => r.startsWith(content));
      assert.ok(at > 1, `${content} is on screen`);
      assert.equal(rows[at - 1], tag, `${tag} sits directly above its text`);
      assert.equal(rows[at - 2], '', `blank row above ${tag}`);
    };
    taggedBlock('weigh the options first', '[think]');
    taggedBlock('a second thought', '[think]');
    taggedBlock('some narration before the tool', '[response]');
    taggedBlock('contents', '[result]');
  });
});

test('in the repainted history the final answer is not glued to the [think] line above it', async () => {
  await withTempDir(async (dir) => {
    const seedStore = new SessionStore(dir);
    const seeded: ContextEntry[] = [
      userInputEntry('write it'),
      aiThinkEntry('the file has been written, now explain'),
      aiResponseEntry('Done - it is written.'),
    ];
    const id = await seedStore.save(seeded);
    const data = await seedStore.load(id);
    assert.ok(data);
    const { frames } = await setup({
      dir,
      initialSession: { id: data!.id, title: data!.title, messages: toWireMessages(data!.entries), entries: data!.entries },
    });
    await waitFor(() => anyFrameIncludes(frames, 'Done - it is written.'));
    const frame = frames.find((f) => f.includes('Done - it is written.') && f.includes('the file has been written'))!;
    const rows = frame.split('\n').map((r) => r.trim());
    const answerRow = rows.findIndex((r) => r.startsWith('Done - it is written.'));
    assert.ok(answerRow > 1);
    assert.equal(rows[answerRow - 1], '[response]', 'the answer sits under its own tag');
    assert.equal(rows[answerRow - 2], '', 'a blank row between the reasoning above and the [response] tag');
  });
});

test('a resumed session repaints from its full entries: [think] blocks and the [scan] collapse reappear, not just the raw wire messages', async () => {
  await withTempDir(async (dir) => {
    const seedStore = new SessionStore(dir);
    const seeded: ContextEntry[] = [userInputEntry('build the thing'), aiThinkEntry('weigh the options first')];
    for (let i = 0; i < 8; i++) {
      seeded.push(aiToolCallEntry({ id: 'c' + i, name: 'read_file', input: { path: 'f' + i } }, false));
      seeded.push(aiToolCallResponseEntry('c' + i, 'contents ' + i, false));
    }
    seeded.push(aiResponseEntry('the thing is built'));
    const id = await seedStore.save(seeded);
    const data = await seedStore.load(id);
    assert.ok(data);

    const { frames } = await setup({
      dir,
      initialSession: { id: data!.id, title: data!.title, messages: toWireMessages(data!.entries), entries: data!.entries },
    });

    assert.ok(anyFrameIncludes(frames, '[think]') && anyFrameIncludes(frames, 'weigh the options first'));
    assert.ok(anyFrameIncludes(frames, '[scan] 6 more tool calls collapsed'));
    assert.ok(anyFrameIncludes(frames, 'the thing is built'));
  });
});

test('a /resume restart handoff also restores the resumed session\'s own submit-history, and a later turn resaves it including the new submission', async () => {
  await withTempDir(async (dir) => {
    const seedStore = new SessionStore(dir);
    const id = await seedStore.save(
      [userInputEntry('what does this project do')],
      undefined,
      ['old draft one', 'old draft two'],
    );
    const data = await seedStore.load(id);
    assert.ok(data);

    const { stdin, frames, store } = await setup({
      dir,
      initialSession: {
        id: data!.id,
        title: data!.title,
        messages: toWireMessages(data!.entries),
        inputHistory: data!.inputHistory,
      },
    });

    // The resumed session's own submit-history is immediately recallable, before any typing.
    stdin.write(UP);
    await waitFor(() => anyFrameIncludes(frames, 'old draft two'));
    assert.ok(anyFrameIncludes(frames, 'old draft two'));
    // Back to the empty draft (there was nothing typed yet before UP) - otherwise the recalled
    // text would still be sitting in the box and the next submission would append onto it.
    stdin.write(DOWN);
    await tick(50);

    // A subsequent real turn's submission is appended to that same history, not replacing it -
    // and the resave persists the combined list back into the resumed session's own file.
    await submit(stdin, 'a brand new submission');
    await waitFor(async () => ((await store.load(id))?.inputHistory ?? []).includes('a brand new submission'), 6000);

    const resaved = await store.load(id);
    assert.ok(resaved);
    assert.deepEqual(resaved.inputHistory, ['old draft one', 'old draft two', 'a brand new submission']);
  });
});

test('/resume: pressing Down before Enter selects the older (second) entry instead of the default newest', async () => {
  await withTempDir(async (dir) => {
    const seedStore = new SessionStore(dir);
    const olderId = await seedStore.save([userInputEntry('older session')]);
    await tick(100);
    await seedStore.save([userInputEntry('newer session')]);

    const { stdin, frames, restartCalls } = await setup({ dir });

    await submit(stdin, '/resume');
    await waitFor(() => anyFrameIncludes(frames, 'Resume a session'));
    await tick(100); // the picker's key handler registers just after its first frame paints
    stdin.write(DOWN);
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => restartCalls.length > 0);

    assert.deepEqual(restartCalls, [olderId]);
  });
});

test('/resume: Escape cancels with no change and no session loaded', async () => {
  await withTempDir(async (dir) => {
    const seedStore = new SessionStore(dir);
    await seedStore.save([userInputEntry('a saved session')]);

    const { stdin, frames, loop } = await setup({ dir });

    await submit(stdin, '/resume');
    await waitFor(() => anyFrameIncludes(frames, 'Resume a session'));
    stdin.write(ESCAPE);
    await waitFor(() => anyFrameIncludes(frames, 'Resume cancelled'));

    assert.ok(anyFrameIncludes(frames, 'Resume cancelled'));
    assert.deepEqual(loop.getMessages(), []);
  });
});

test('/mode opens a picker listing all five modes', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir });

    await submit(stdin, '/mode');
    await waitFor(() => anyFrameIncludes(frames, 'Choose a mode'));

    assert.ok(anyFrameIncludes(frames, 'Choose a mode'));
    assert.ok(anyFrameIncludes(frames, 'Auto'));
    assert.ok(anyFrameIncludes(frames, 'Accept Edits'));
    assert.ok(anyFrameIncludes(frames, 'Plan'));
    assert.ok(anyFrameIncludes(frames, 'Ultra-Plan'));

    // Cancel rather than leaving the picker's pending promise (and processTurn) dangling
    // unresolved after the test ends.
    stdin.write(ESCAPE);
    await tick(50);
  });
});

test('Ctrl+C force-recovers the UI (not exit) even when the stuck turn never actually settles', async () => {
  await withTempDir(async (dir) => {
    // Real bug reported 2026-09-26: a genuinely hung session had no way to be stopped from the
    // keyboard at all (exitOnCtrlC: false + InputBox's own key.ctrl catch-all made Ctrl+C a
    // complete no-op). Escape alone doesn't cover this case either - it only *asks* the in-flight
    // call to abort, which does nothing if that signal never reaches whatever's actually stuck.
    // HangingProvider's promise never settles at all, so this proves the recovery is real and
    // unconditional - not just "the abort happened to work this time."
    const { stdin, frames, lastFrame } = await setup({ dir, provider: new HangingProvider() });

    await submit(stdin, 'this will hang forever');
    await waitFor(() => (lastFrame() ?? '').includes('Thinking...'));

    stdin.write('\u0003'); // Ctrl+C's raw byte
    await waitFor(() => anyFrameIncludes(frames, 'Stopped (Ctrl+C)'));

    assert.ok(anyFrameIncludes(frames, 'Stopped (Ctrl+C)'));
    assert.ok(!(lastFrame() ?? '').includes('Thinking...'));

    // Input must genuinely work again, not just look reset - submit a real new message and
    // confirm a fresh turn actually starts (the input box isn't still disabled underneath).
    const framesBeforeResubmit = frames.length;
    await submit(stdin, 'are you responsive now');
    await waitFor(() => frames.slice(framesBeforeResubmit).some((f) => f.includes('Thinking...')));
  });
});

test('a stale, force-recovered turn that eventually settles anyway never shows its late answer', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, lastFrame } = await setup({ dir, provider: new DelayedAnswerProvider(150) });

    await submit(stdin, 'first message');
    await waitFor(() => (lastFrame() ?? '').includes('Thinking...'));

    stdin.write('\u0003');
    await waitFor(() => anyFrameIncludes(frames, 'Stopped (Ctrl+C)'));
    assert.ok(anyFrameIncludes(frames, 'Stopped (Ctrl+C)'));

    // Wait past the provider's own delay so the abandoned call actually settles in the
    // background - its answer must never reach the screen, and it must not re-disable input.
    await tick(300);
    assert.ok(!anyFrameIncludes(frames, 'stale answer, arrived too late'));
    assert.ok(!(lastFrame() ?? '').includes('Thinking...'));
  });
});

test('Tab cycles through the five modes in order, independent of /mode', async () => {
  await withTempDir(async (dir) => {
    const { stdin, lastFrame } = await setup({ dir });

    assert.ok((lastFrame() ?? '').includes('Mode: Manual'));

    stdin.write(TAB);
    await waitFor(() => (lastFrame() ?? '').includes('Mode: Auto'));

    stdin.write(TAB);
    await waitFor(() => (lastFrame() ?? '').includes('Mode: Accept Edits'));

    stdin.write(TAB);
    await waitFor(() => (lastFrame() ?? '').includes('Mode: Plan'));

    stdin.write(TAB);
    await waitFor(() => (lastFrame() ?? '').includes('Mode: Ultra-Plan'));

    // Wraps back around to Manual after the last mode.
    stdin.write(TAB);
    await waitFor(() => (lastFrame() ?? '').includes('Mode: Manual'));
  });
});

test('/set-sessionname with no active session says so instead of renaming', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir });

    await submit(stdin, '/set-sessionname whatever');
    await waitFor(() => anyFrameIncludes(frames, 'No active session yet'));

    assert.ok(anyFrameIncludes(frames, 'No active session yet'));
  });
});

test('/set-sessionname with no argument shows a usage error instead of renaming', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, store } = await setup({ dir });

    await submit(stdin, 'a message to create a session');
    await tick(100);

    await submit(stdin, '/set-sessionname');
    await waitFor(() => anyFrameIncludes(frames, 'Usage: /set-sessionname'));

    assert.ok(anyFrameIncludes(frames, 'Usage: /set-sessionname'));
    const manifest = await store.readManifest();
    assert.notEqual(manifest[0].title, ''); // untouched - still the auto-derived title
  });
});

test('/set-sessionname renames the current session, persisted to both the manifest and the session file', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, store } = await setup({ dir });

    await submit(stdin, 'a message to create a session');
    await waitFor(async () => (await store.readManifest()).length > 0);
    const before = await store.readManifest();
    const id = before[0].id;

    await submit(stdin, '/set-sessionname my custom title');
    await waitFor(() => anyFrameIncludes(frames, 'Session renamed to "my custom title".'));

    assert.ok(anyFrameIncludes(frames, 'Session renamed to "my custom title".'));
    const data = await store.load(id);
    assert.equal(data?.title, 'my custom title');
    const manifest = await store.readManifest();
    assert.equal(manifest.find((m) => m.id === id)?.title, 'my custom title');
  });
});

test('/set opens its family dropdown; choosing a setting prefills the input box instead of running it', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, lastFrame, store } = await setup({ dir });

    // Typing the bare name is enough now - no '-' and no Enter needed to see the family.
    await type(stdin, '/set');
    await waitFor(() => (lastFrame() ?? '').includes('/set commands'));
    // The palette unmounts and the family dropdown takes over input - two commits, not one.
    await waitFor(() => (lastFrame() ?? '').includes('/set-sessionname'));

    // Row 0 is the bare /set, which is `select: 'none'` - Enter on it deliberately does nothing
    // and leaves the list open, so the real choices are reached by arrowing down. The settle wait is
    // the same one the palette test uses: the dropdown being drawn and its useInput being subscribed
    // are two moments, and under full-suite load an Enter in between reached the input box instead.
    await tick(150);
    stdin.write(ENTER);
    await tick(50);
    assert.ok((lastFrame() ?? '').includes('/set commands'), 'the inert first row keeps the list open');

    // Down until /set-sessionname is the selected row - rows are alphabetical and the family grows,
    // so no fixed count.
    for (let i = 0; i < 30 && !(lastFrame() ?? '').includes('> /set-sessionname'); i++) {
      stdin.write(DOWN);
      await tick(50);
    }
    stdin.write(ENTER);
    await waitFor(() => (lastFrame() ?? '').includes('/set-sessionname '));

    // Prefilled, not run: the command needs an argument the dropdown cannot collect.
    assert.equal((lastFrame() ?? '').includes('/set commands'), false);
    assert.equal(anyFrameIncludes(frames, 'Session renamed'), false);
    assert.deepEqual(await store.readManifest(), []);

    // Finish typing the argument and submit for real, proving the prefilled text is genuinely
    // live in the box (not just painted for one frame).
    await type(stdin, 'finished typing');
    stdin.write(ENTER);
    await waitFor(() => anyFrameIncludes(frames, 'No active session yet'));
    assert.ok(anyFrameIncludes(frames, 'No active session yet')); // no session exists in this test
  });
});

test('/set: Escape dismisses the dropdown with no change', async () => {
  await withTempDir(async (dir) => {
    const { stdin, lastFrame } = await setup({ dir });

    await type(stdin, '/set');
    await waitFor(() => (lastFrame() ?? '').includes('/set commands'));

    stdin.write(ESCAPE);
    await tick(50);

    assert.equal((lastFrame() ?? '').includes('/set commands'), false, 'Escape closes the list');
  });
});

test('typing "/set-" narrows the same dropdown to the family members the palette hides', async () => {
  await withTempDir(async (dir) => {
    const { stdin, lastFrame } = await setup({ dir });

    await type(stdin, '/set-');
    await waitFor(() => (lastFrame() ?? '').includes('/set-sessionname'));
    assert.ok((lastFrame() ?? '').includes('/set commands'));

    // matchCommands would show nothing at all for this prefix - a hidden command is excluded even
    // once its own prefix is fully typed - so without this dropdown the palette would go blank.
    stdin.write(DOWN);
    await tick(50);
    stdin.write(ENTER);
    await waitFor(() => (lastFrame() ?? '').includes('/set-sessionname '));
    assert.equal((lastFrame() ?? '').includes('/set commands'), false);
  });
});

test('/config opens its family dropdown; choosing one prefills the input box instead of running it', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, lastFrame } = await setup({ dir });

    await type(stdin, '/config');
    await waitFor(() => (lastFrame() ?? '').includes('/config commands'));
    // The palette unmounts and the family dropdown takes over input - two commits, not one.
    await waitFor(() => (lastFrame() ?? '').includes('/config-highlightcolor'));

    // Down until /config-highlightcolor is the selected row - the family grows, so no fixed count.
    for (let i = 0; i < 10 && !(lastFrame() ?? '').includes('> /config-highlightcolor'); i++) {
      stdin.write(DOWN);
      await tick(50);
    }
    stdin.write(ENTER);
    await waitFor(() => (lastFrame() ?? '').includes('/config-highlightcolor '));

    assert.equal((lastFrame() ?? '').includes('/config commands'), false);
    assert.equal(anyFrameIncludes(frames, 'Highlight color set'), false);
  });
});

test('typing "/config-" narrows the same dropdown to the family members the palette hides', async () => {
  await withTempDir(async (dir) => {
    const { stdin, lastFrame } = await setup({ dir });

    await type(stdin, '/config-');
    await waitFor(() => (lastFrame() ?? '').includes('/config-highlightcolor'));
    assert.ok((lastFrame() ?? '').includes('/config commands'));
  });
});

test('/config itself (unlike hidden /config-* entries) shows up in the bare "/" palette', async () => {
  await withTempDir(async (dir) => {
    const { stdin, lastFrame } = await setup({ dir });

    await type(stdin, '/');
    await waitFor(() => (lastFrame() ?? '').includes('/config'));
  });
});

test('/config-highlightcolor with no argument shows a usage error, writes nothing', async () => {
  await withTempDir(async (dir) => {
    const projectRoot = dir;
    const { stdin, lastFrame } = await setup({ dir, projectRoot });

    // A trailing space (not the bare name alone) is how this is actually reachable in real use -
    // typing the bare name with no space keeps the live /config-* family picker open (see
    // composingConfigFamily/configFamilyOpen), which owns Enter itself (select+prefill) rather
    // than ever handing the keystroke to handleSubmit. A space is exactly what the picker's own
    // prefill already appends, and what ends "composing" the command name (isComposingCommand).
    await submit(stdin, '/config-highlightcolor ');
    await waitFor(() => (lastFrame() ?? '').includes('Usage: /config-highlightcolor'));

    const local = await new ConfigStore(projectRoot).readScope('local');
    assert.equal(local.highlightColor, undefined);
  });
});

test('/config-highlightcolor with an unrecognized color shows an error, writes nothing', async () => {
  await withTempDir(async (dir) => {
    const projectRoot = dir;
    const { stdin, lastFrame } = await setup({ dir, projectRoot });

    await submit(stdin, '/config-highlightcolor notarealcolor');
    await waitFor(() => (lastFrame() ?? '').includes('Unrecognized color "notarealcolor"'));

    const local = await new ConfigStore(projectRoot).readScope('local');
    assert.equal(local.highlightColor, undefined);
  });
});

test('/config-highlightcolor with no trusted project says so instead of writing anywhere', async () => {
  await withTempDir(async (dir) => {
    // No projectRoot passed - same as an untrusted/no-project run (App.tsx's own contract).
    const { stdin, frames } = await setup({ dir });

    await submit(stdin, '/config-highlightcolor #112233');
    await waitFor(() => anyFrameIncludes(frames, 'No trusted project in this directory'));

    assert.ok(anyFrameIncludes(frames, 'No trusted project in this directory'));
  });
});

test('/config-highlightcolor (bare) and /config-local-highlightcolor both write the same project-shared scope', async () => {
  await withTempDir(async (dir) => {
    const projectRoot = dir;
    const { stdin, frames, lastFrame } = await setup({ dir, projectRoot });

    await submit(stdin, '/config-highlightcolor #112233');
    await waitFor(() => (lastFrame() ?? '').includes('Highlight color set to #112233 (local)'));
    assert.equal((await new ConfigStore(projectRoot).readScope('local')).highlightColor, '#112233');
    // Never touches the global file.
    assert.equal(anyFrameIncludes(frames, '#112233 (global)'), false);

    await submit(stdin, '/config-local-highlightcolor blueBright');
    await waitFor(() => (lastFrame() ?? '').includes('Highlight color set to blueBright (local)'));
    assert.equal((await new ConfigStore(projectRoot).readScope('local')).highlightColor, 'blueBright');
  });
});

test('/config-global-highlightcolor writes only the global scope, isolated from the real ~/.o4c during the test', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    const projectRoot = join(dir, 'project');
    const { stdin, lastFrame } = await setup({ dir: join(dir, 'sessions'), projectRoot, configGlobalDir });

    await submit(stdin, '/config-global-highlightcolor #445566');
    await waitFor(() => (lastFrame() ?? '').includes('Highlight color set to #445566 (global)'));

    const store = new ConfigStore(projectRoot, configGlobalDir);
    assert.equal((await store.readScope('global')).highlightColor, '#445566');
    // The project-shared (local) scope is untouched.
    assert.equal((await store.readScope('local')).highlightColor, undefined);
  });
});

test('/set-contextwindowtype with no argument shows the current type and all four', async () => {
  await withTempDir(async (dir) => {
    const projectRoot = join(dir, 'project');
    const configGlobalDir = join(dir, 'fake-global');
    const contextWindowType = contextWindowTypeControl({ type: 'floating' });
    const { stdin, frames } = await setup({ dir: join(dir, 'sessions'), projectRoot, configGlobalDir, contextWindowType });

    await submit(stdin, '/set-contextwindowtype');
    await waitFor(() => anyFrameSays(frames, 'Context window type: floating.'));
    for (const type of ['none -', 'floating -', 'pointer -', 'curated -']) assert.ok(anyFrameSays(frames, type));
  });
});

test('/set-contextwindowtype saves the project value and switches the running session at once', async () => {
  await withTempDir(async (dir) => {
    const projectRoot = join(dir, 'project');
    const configGlobalDir = join(dir, 'fake-global');
    const contextWindowType = contextWindowTypeControl({ type: 'floating' });
    const { stdin, frames } = await setup({ dir: join(dir, 'sessions'), projectRoot, configGlobalDir, contextWindowType });

    await submit(stdin, '/set-contextwindowtype curated 20%');
    await waitFor(() => anyFrameSays(frames, 'Now in effect: curated, loading up to 20% of the context window.'));
    const configStore = new ConfigStore(projectRoot, configGlobalDir);
    assert.equal((await configStore.readScope('local')).contextWindowType, 'curated 20%');
    assert.deepEqual(contextWindowType.current(), { type: 'curated', budget: { fraction: 0.2 } });

    await submit(stdin, '/set-contextwindowtype default');
    await waitFor(() => anyFrameSays(frames, 'Saved context window type cleared (local). Now in effect: floating.'));
    assert.equal((await configStore.readScope('local')).contextWindowType, undefined);
    assert.equal(contextWindowType.current().type, 'floating');
  });
});

test('/set-global-contextwindowtype under a project with its own value says the project still wins, and changes nothing live', async () => {
  await withTempDir(async (dir) => {
    const projectRoot = join(dir, 'project');
    const configGlobalDir = join(dir, 'fake-global');
    const contextWindowType = contextWindowTypeControl({ type: 'floating' });
    const { stdin, frames } = await setup({ dir: join(dir, 'sessions'), projectRoot, configGlobalDir, contextWindowType });

    await submit(stdin, '/set-contextwindowtype pointer');
    await waitFor(() => anyFrameSays(frames, 'Now in effect: pointer.'));
    await submit(stdin, '/set-global-contextwindowtype none');
    await waitFor(() => anyFrameSays(frames, 'This project has its own value, which still wins here. Now in effect: pointer.'));
    assert.equal((await new ConfigStore(projectRoot, configGlobalDir).readScope('global')).contextWindowType, 'none');
    assert.equal(contextWindowType.current().type, 'pointer');
  });
});

test('/set-contextwindowtype with an unknown type or a budget on the wrong type writes nothing', async () => {
  await withTempDir(async (dir) => {
    const projectRoot = join(dir, 'project');
    const configGlobalDir = join(dir, 'fake-global');
    const { stdin, frames } = await setup({ dir: join(dir, 'sessions'), projectRoot, configGlobalDir });

    await submit(stdin, '/set-contextwindowtype sliding');
    await waitFor(() => anyFrameSays(frames, '"sliding" isn\'t a context window type.'));
    await submit(stdin, '/set-contextwindowtype pointer 20%');
    await waitFor(() => anyFrameSays(frames, '"pointer 20%" isn\'t a context window type.'));
    assert.equal((await new ConfigStore(projectRoot, configGlobalDir).readScope('local')).contextWindowType, undefined);
  });
});

test('/worked hands its argument to the history store and shows the answer; without a store it says why', async () => {
  await withTempDir(async (dir) => {
    const args: string[] = [];
    const withStore = await setup({ dir, markWorked: (arg) => (args.push(arg), 'Marked #7 "a task" as worked.') });
    await submit(withStore.stdin, '/worked #7');
    await waitFor(() => anyFrameSays(withStore.frames, 'Marked #7 "a task" as worked.'));
    assert.deepEqual(args, [' #7']);
    withStore.unmount();

    const without = await setup({ dir });
    await submit(without.stdin, '/worked');
    await waitFor(() => anyFrameSays(without.frames, 'No task history here - it needs a trusted project'));
  });
});

test('/set-steplimit: shows the limit, sets it for the next turn (the picker offers that many more), 0 removes it', async () => {
  await withTempDir(async (dir) => {
    const projectRoot = dir;
    const configGlobalDir = join(dir, 'global');
    const { stdin, frames, lastFrame } = await setup({ dir, projectRoot, configGlobalDir, provider: new ManyToolCallsProvider(6) });

    // Run on select: Enter on the bare name shows the limit instead of waiting for an argument, and
    // leaves the input box empty.
    await submit(stdin, '/set-steplimit');
    await waitFor(() => anyFrameIncludes(frames, 'Step limit: 25 steps (the default)'));
    await tick(100);
    assert.match(lastFrame() ?? '', /│ >\s+│/, 'the input box is empty again');

    await submit(stdin, '/set-steplimit ten');
    await waitFor(() => anyFrameIncludes(frames, '"ten" isn\'t a whole number'));

    await submit(stdin, '/set-steplimit 3');
    await waitFor(() => anyFrameIncludes(frames, 'Step limit set to 3 steps (this project)'));
    assert.equal((await new ConfigStore(projectRoot, configGlobalDir).readScope('local')).stepLimit, 3);

    await submit(stdin, 'scan everything');
    await waitFor(() => (lastFrame() ?? '').includes('The model has taken 3 steps this turn'));
    assert.ok(hasRow(lastFrame() ?? '', 'Continue', 'allow another 3 steps'));
    stdin.write(ESCAPE);
    await waitFor(() => !(lastFrame() ?? '').includes('The model has taken 3 steps this turn'));

    await submit(stdin, '/set-global-steplimit 0');
    await waitFor(() => anyFrameIncludes(frames, 'This project has its own step limit, 3 steps, which wins here'));
    assert.equal((await new ConfigStore(projectRoot, configGlobalDir).readScope('global')).stepLimit, 0);

    await submit(stdin, '/set-steplimit off');
    await waitFor(() => anyFrameIncludes(frames, 'Step limit set to no limit (this project)'));
    await submit(stdin, 'scan again');
    await waitFor(() => anyFrameIncludes(frames, 'done scanning'));
  });
});

test('/set-sessionsToSave with no argument shows a usage error, writes nothing', async () => {
  await withTempDir(async (dir) => {
    const projectRoot = dir;
    const { stdin, lastFrame } = await setup({ dir, projectRoot });

    await submit(stdin, '/set-sessionsToSave ');
    await waitFor(() => (lastFrame() ?? '').includes('Usage: /set-sessionsToSave'));

    const local = await new ConfigStore(projectRoot).readScope('local');
    assert.equal(local.sessionsToSave, undefined);
  });
});

test('/set-sessionsToSave with a non-numeric or non-positive value shows an error, writes nothing', async () => {
  await withTempDir(async (dir) => {
    const projectRoot = dir;
    const { stdin, lastFrame } = await setup({ dir, projectRoot });

    await submit(stdin, '/set-sessionsToSave abc');
    await waitFor(() => (lastFrame() ?? '').includes('"abc" isn\'t a positive whole number'));

    await submit(stdin, '/set-sessionsToSave 0');
    await waitFor(() => (lastFrame() ?? '').includes('"0" isn\'t a positive whole number'));

    await submit(stdin, '/set-sessionsToSave -3');
    await waitFor(() => (lastFrame() ?? '').includes('"-3" isn\'t a positive whole number'));

    const local = await new ConfigStore(projectRoot).readScope('local');
    assert.equal(local.sessionsToSave, undefined);
  });
});

test('/set-sessionsToSave with no trusted project says so instead of writing anywhere', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir });

    await submit(stdin, '/set-sessionsToSave 5');
    await waitFor(() => anyFrameIncludes(frames, 'No trusted project in this directory'));

    assert.ok(anyFrameIncludes(frames, 'No trusted project in this directory'));
  });
});

test('/set-sessionsToSave (bare) and /set-local-sessionsToSave both write the same project-shared scope, and take effect immediately', async () => {
  await withTempDir(async (dir) => {
    const projectRoot = dir;
    const { stdin, frames, lastFrame, store } = await setup({ dir, projectRoot });

    await submit(stdin, '/set-sessionsToSave 5');
    await waitFor(() => (lastFrame() ?? '').includes('Sessions to save set to 5 (local)'));
    assert.equal((await new ConfigStore(projectRoot).readScope('local')).sessionsToSave, 5);
    assert.equal(store.maxSessions, 5); // live effect, not just persisted for the next launch
    // Never touches the global file.
    assert.equal(anyFrameIncludes(frames, '(global)'), false);

    await submit(stdin, '/set-local-sessionsToSave 7');
    await waitFor(() => (lastFrame() ?? '').includes('Sessions to save set to 7 (local)'));
    assert.equal((await new ConfigStore(projectRoot).readScope('local')).sessionsToSave, 7);
    assert.equal(store.maxSessions, 7);
  });
});

test('/set-global-sessionsToSave writes only the global scope, isolated from the real ~/.o4c during the test', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    const projectRoot = join(dir, 'project');
    const { stdin, lastFrame } = await setup({ dir: join(dir, 'sessions'), projectRoot, configGlobalDir });

    await submit(stdin, '/set-global-sessionsToSave 3');
    await waitFor(() => (lastFrame() ?? '').includes('Sessions to save set to 3 (global)'));

    const configStore = new ConfigStore(projectRoot, configGlobalDir);
    assert.equal((await configStore.readScope('global')).sessionsToSave, 3);
    // The project-shared (local) scope is untouched.
    assert.equal((await configStore.readScope('local')).sessionsToSave, undefined);
  });
});

// ---- /think persistence across the end-of-turn reload ----

test('/think writes the scope the merged read returns, so the level survives a reload instead of snapping back', async () => {
  await withTempDir(async (dir) => {
    // The exact shape of the 2026-10-09 report: the user picks high/med/low, and at the next
    // end-of-turn reload the footer is back to xhigh. Cause was not the reload or the persistence
    // but the asymmetry between them - `/think` wrote ~/.o4c/config.json while the restore read the
    // merged view, where the project's local config.json (seeded as a snapshot of global when the
    // project was trusted) held an older xhigh that shadowed every later choice, permanently.
    const configGlobalDir = join(dir, 'fake-global');
    const projectRoot = join(dir, 'project');
    const globalStore = new ConfigStore(projectRoot, configGlobalDir);
    await globalStore.set('global', 'thinkLevelByModel', { 'test-model': 'xhigh' });
    await globalStore.set('local', 'thinkLevelByModel', { 'test-model': 'xhigh', 'other-model': 'low' });

    const { stdin, lastFrame } = await setup({ dir: join(dir, 'sessions'), projectRoot, configGlobalDir });
    await submit(stdin, '/think med');
    await waitFor(() => (lastFrame() ?? '').includes('Thinking level set to med'));

    // The effective value - what the next launch reads - is the chosen one, which is the whole point.
    await waitFor(async () => {
      const saved = (await globalStore.get('thinkLevelByModel')) as Record<string, unknown>;
      return saved?.['test-model'] === 'med';
    });
    // Written into the file that actually wins, and only that one.
    assert.deepEqual((await globalStore.readScope('local')).thinkLevelByModel, {
      'test-model': 'med',
      'other-model': 'low', // the rest of that file's own map is left alone
    });
    // Never flattens the resolved view into one scope: global keeps its own entries, untouched.
    assert.deepEqual((await globalStore.readScope('global')).thinkLevelByModel, { 'test-model': 'xhigh' });

    // And a fresh mount - which is all the end-of-turn reload is - comes up on med, not xhigh.
    const reloaded = await setup({ dir: join(dir, 'sessions'), projectRoot, configGlobalDir });
    await waitFor(() => (reloaded.lastFrame() ?? '').includes('Think: med'));
  });
});

// ---- /set-think, /set-local-think, /set-global-think (a picklist, for the NEXT session) ----

async function openThinkScopePicker(
  stdin: { write: (data: string) => void },
  frames: string[],
  command: string,
): Promise<void> {
  await submit(stdin, command);
  await waitFor(() => anyFrameIncludes(frames, 'Thinking level for new sessions'));
  await tick(150); // the picker's key handler registers just after its first frame paints
}

test('/set-think stores the level for the next session, per model, and leaves this one alone', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    const { stdin, frames, lastFrame, restartCalls } = await setup({ dir, projectRoot: dir, configGlobalDir });
    assert.match(lastFrame() ?? '', /Think: med/); // the built-in default, nothing stored yet

    await openThinkScopePicker(stdin, frames, '/set-think');
    stdin.write(DOWN); // default -> nothink
    await tick(100);
    stdin.write(DOWN); // -> low
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => anyFrameSays(frames, 'Thinking level for new sessions set to low (local).'));

    // Stored per model id, in the project tier only.
    const store = new ConfigStore(dir, configGlobalDir);
    assert.deepEqual((await store.readScope('local')).thinkLevelByModel, { 'test-model': 'low' });
    assert.equal((await store.readScope('global')).thinkLevelByModel, undefined);

    // The running session is untouched - no reload, and the footer still reads med. This is the
    // whole difference from /think, and the message says so rather than leaving it to be noticed.
    assert.deepEqual(restartCalls, []);
    assert.match(lastFrame() ?? '', /Think: med/);
    assert.ok(anyFrameSays(frames, 'This session stays on med - use /think to change it now.'));
  });
});

test('/set-local-think is the same command as /set-think, writing the same tier', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    const { stdin, frames } = await setup({ dir, projectRoot: dir, configGlobalDir });
    await openThinkScopePicker(stdin, frames, '/set-local-think');
    stdin.write(DOWN); // default -> nothink
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => anyFrameSays(frames, 'Thinking level for new sessions set to nothink (local).'));
    const store = new ConfigStore(dir, configGlobalDir);
    assert.deepEqual((await store.readScope('local')).thinkLevelByModel, { 'test-model': 'nothink' });
  });
});

test('/set-global-think writes only the machine tier, and says when the project still wins', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    const store = new ConfigStore(dir, configGlobalDir);
    await store.set('local', 'thinkLevelByModel', { 'test-model': 'high' });
    const { stdin, frames } = await setup({ dir, projectRoot: dir, configGlobalDir });

    await openThinkScopePicker(stdin, frames, '/set-global-think');
    stdin.write(DOWN); // default -> nothink
    await tick(100);
    stdin.write(DOWN); // -> low
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => anyFrameSays(frames, 'Thinking level for new sessions set to low (global).'));
    assert.ok(anyFrameSays(frames, 'This project has its own value, which still wins here.'));

    assert.deepEqual((await store.readScope('global')).thinkLevelByModel, { 'test-model': 'low' });
    assert.deepEqual((await store.readScope('local')).thinkLevelByModel, { 'test-model': 'high' }, 'untouched');
  });
});

test('the default row clears the stored level rather than pinning one, so a model can be put back', async () => {
  await withTempDir(async (dir) => {
    // The 2026-10-09 trap this row exists for: a level stored once won every launch, could not be
    // unset from inside o4c, and copy-on-trust carried it into every project trusted afterwards.
    const configGlobalDir = join(dir, 'fake-global');
    const store = new ConfigStore(dir, configGlobalDir);
    await store.set('local', 'thinkLevelByModel', { 'test-model': 'nothink', 'other-model': 'high' });
    const { stdin, frames } = await setup({ dir, projectRoot: dir, configGlobalDir });

    await openThinkScopePicker(stdin, frames, '/set-think');
    // The list opens on the stored level (nothink), so the default row is one step up - which is
    // also the proof that the picker reflects what this tier currently holds.
    stdin.write(UP);
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => anyFrameSays(frames, 'Stored thinking level cleared (local);'));
    assert.ok(anyFrameSays(frames, "follow this machine's choice (currently med)"));

    // This model's entry is gone; every other model in the same file is left alone.
    assert.deepEqual((await store.readScope('local')).thinkLevelByModel, { 'other-model': 'high' });
  });
});

test('/set-think with no trusted project says so instead of opening a picker', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir }); // no projectRoot: no local tier to write
    await submit(stdin, '/set-think');
    await waitFor(() => anyFrameIncludes(frames, 'No trusted project in this directory'));
    assert.ok(anyFrameIncludes(frames, 'use /set-global-think instead'));
    assert.equal(anyFrameIncludes(frames, 'Thinking level for new sessions ('), false);
  });
});

test('a stored level is what the next session starts on, which is what /set-think is for', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    await new ConfigStore(dir, configGlobalDir).set('global', 'thinkLevelByModel', { 'test-model': 'low' });
    // A fresh mount is exactly what the next launch does.
    const { lastFrame } = await setup({ dir, projectRoot: dir, configGlobalDir });
    await waitFor(() => (lastFrame() ?? '').includes('Think: low'));
  });
});

// ---- /set-sessionview, /set-local-sessionview, /set-global-sessionview (a picklist) ----

async function openViewPicker(
  stdin: { write: (data: string) => void },
  frames: string[],
  command: string,
): Promise<void> {
  await submit(stdin, command);
  await waitFor(() => anyFrameIncludes(frames, 'Choose the session view'));
  await tick(150); // the picker's key handler registers just after its first frame paints
}

test('/set-sessionview opens a picklist with default (global), compact and full; Esc leaves everything unchanged', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    const { stdin, frames } = await setup({ dir, projectRoot: dir, configGlobalDir });
    await openViewPicker(stdin, frames, '/set-sessionview');
    assert.ok(anyFrameIncludes(frames, 'default (global)'));
    assert.ok(anyFrameIncludes(frames, 'compact'));
    assert.ok(anyFrameIncludes(frames, 'full'));

    stdin.write(ESCAPE);
    await waitFor(() => anyFrameIncludes(frames, 'Session view unchanged.'));
    assert.equal((await new ConfigStore(dir, configGlobalDir).readScope('local')).sessionView, undefined);
    assert.equal((await new ConfigStore(dir, configGlobalDir).readScope('global')).sessionView, undefined);
  });
});

// Asked for 2026-10-11: setting the view reloads the window every time, so the old
// "It takes effect at the next reload or /resume" sentence has nothing left to say and is gone.
// This case is the one that used to show it - reloads are off (`reloadAfterTurn` is undefined in
// setup) and nothing has been submitted, so there is no session id. It must still reload, and with
// no entries there is nothing to save, so the handoff carries no resume id.
test('/set-local-sessionview choosing full writes only the project tier and reloads at once, with no "next reload" note', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    const { stdin, frames, restartCalls } = await setup({ dir, projectRoot: dir, configGlobalDir });
    await openViewPicker(stdin, frames, '/set-local-sessionview');
    stdin.write(DOWN); // default (global) -> compact
    await tick(100);
    stdin.write(DOWN); // -> full
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => anyFrameIncludes(frames, 'Session view set to full (local).'));
    assert.equal(anyFrameIncludes(frames, 'takes effect at the next reload or /resume'), false);
    const store = new ConfigStore(dir, configGlobalDir);
    assert.equal((await store.readScope('local')).sessionView, 'full');
    assert.equal((await store.readScope('global')).sessionView, undefined);
    await waitFor(() => restartCalls.length > 0);
    assert.deepEqual(restartCalls, [undefined]);
  });
});

// The reload is not gated on `reloadAfterTurn` (off here): that flag governs the per-turn repaint,
// not whether a restart is possible at all. And because a reload repaints from saved history, the
// session has to be saved before the handoff or the conversation would be lost - so the restart
// must carry a real resume id, not undefined.
test('/set-sessionview reloads even with per-turn reloads off, carrying the saved session id', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    const plain: LLMProvider = {
      name: 'plain-reply-test',
      async complete(): Promise<CompletionResponse> {
        return { content: 'just chatting, no tools', toolCalls: [], stopReason: 'end_turn' };
      },
    };
    const { stdin, frames, store, restartCalls } = await setup({
      dir,
      projectRoot: dir,
      configGlobalDir,
      provider: plain,
    });
    await submit(stdin, 'hello there');
    await waitFor(() => anyFrameIncludes(frames, 'just chatting, no tools'));
    await waitFor(async () => (await store.readManifest()).length > 0);
    const id = (await store.readManifest())[0].id;

    await openViewPicker(stdin, frames, '/set-local-sessionview');
    stdin.write(DOWN);
    await tick(100);
    stdin.write(DOWN); // -> full
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => restartCalls.length > 0);
    assert.deepEqual(restartCalls, [id]);
    assert.equal(anyFrameIncludes(frames, 'takes effect at the next reload or /resume'), false);
  });
});

test('the footer shows the view loaded from config at startup, the effective value not the global one', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    const store = new ConfigStore(dir, configGlobalDir);
    await store.set('global', 'sessionView', 'compact');
    await store.set('local', 'sessionView', 'full'); // the project's own value wins
    // cli.ts resolves the merged value at every launch and passes it in; this is that value.
    const { lastFrame } = await setup({ dir, projectRoot: dir, configGlobalDir, sessionView: 'full' });
    assert.match(lastFrame() ?? '', /view: full \| Think: /);
  });
});

// Split in two 2026-10-11: setting the view now reloads the window, so the two halves of this
// check cannot share one app instance - the first set unmounts it before the second picker could
// open. Each half gets its own instance, and the half that needs a project value already in place
// seeds it through ConfigStore instead of setting it through the picker.
test('the footer follows a /set-sessionview change', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    const { stdin, frames, lastFrame } = await setup({ dir, projectRoot: dir, configGlobalDir });
    assert.match(lastFrame() ?? '', /view: compact \| Think: /);

    await openViewPicker(stdin, frames, '/set-local-sessionview');
    stdin.write(DOWN); // default (global) -> compact
    await tick(100);
    stdin.write(DOWN); // -> full
    await tick(100);
    stdin.write(ENTER);
    // Asserted over all frames, not lastFrame(): the reload exits right after this repaint, so the
    // footer's new value has to be caught in the frame it was drawn in.
    await waitFor(() => frames.some((f) => f.includes('view: full')));
  });
});

test('the footer ignores a global /set-sessionview change the project overrides', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    // The project value is seeded directly, so this instance only has to perform the global set.
    await new ConfigStore(dir, configGlobalDir).set('local', 'sessionView', 'full');
    // `sessionView` is the merged value cli.ts resolves at launch and passes in - the config write
    // above is what the command handler re-reads, but the startup footer comes from this prop.
    const { stdin, frames, lastFrame } = await setup({
      dir,
      projectRoot: dir,
      configGlobalDir,
      sessionView: 'full',
    });
    assert.match(lastFrame() ?? '', /view: full \| Think: /);

    // Set the GLOBAL value to compact: the project's `full` still wins, so the footer must keep
    // saying full. The displayed value is re-resolved from the merged config for this reason.
    await openViewPicker(stdin, frames, '/set-global-sessionview');
    stdin.write(ENTER); // the global list has no `default` row, so it opens on compact already
    await waitFor(() => anyFrameIncludes(frames, 'Session view set to compact (global).'));
    assert.ok(anyFrameIncludes(frames, 'This project has its own value (full), which still wins here.'));
    assert.ok(frames.some((f) => /view: full \| Think: /.test(f)));
  });
});

test('default (global) copies the current global value into the project', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    await new ConfigStore(dir, configGlobalDir).set('global', 'sessionView', 'full');
    const { stdin, frames } = await setup({ dir, projectRoot: dir, configGlobalDir });
    await openViewPicker(stdin, frames, '/set-sessionview'); // opens on default (global): no project value yet
    stdin.write(ENTER);
    await waitFor(() => anyFrameIncludes(frames, 'Session view set to full (local, copied from the global value).'));
    assert.equal((await new ConfigStore(dir, configGlobalDir).readScope('local')).sessionView, 'full');
  });
});

test('default (global) with no global value copies compact', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    const { stdin, frames } = await setup({ dir, projectRoot: dir, configGlobalDir });
    await openViewPicker(stdin, frames, '/set-sessionview');
    stdin.write(ENTER);
    await waitFor(() => anyFrameIncludes(frames, 'Session view set to compact (local, copied from the global value).'));
    assert.equal((await new ConfigStore(dir, configGlobalDir).readScope('local')).sessionView, 'compact');
  });
});

test('/set-global-sessionview offers only compact and full and writes only the global tier', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    const { stdin, frames, lastFrame } = await setup({ dir, projectRoot: dir, configGlobalDir });
    await openViewPicker(stdin, frames, '/set-global-sessionview');
    assert.equal((lastFrame() ?? '').includes('default (global) '), false, 'no default row on the global picker');
    stdin.write(DOWN); // compact -> full
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => anyFrameIncludes(frames, 'Session view set to full (global).'));
    const store = new ConfigStore(dir, configGlobalDir);
    assert.equal((await store.readScope('global')).sessionView, 'full');
    assert.equal((await store.readScope('local')).sessionView, undefined);
  });
});

test('a global choice mentions a project value that still wins', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    await new ConfigStore(dir, configGlobalDir).set('local', 'sessionView', 'compact');
    const { stdin, frames } = await setup({ dir, projectRoot: dir, configGlobalDir });
    await openViewPicker(stdin, frames, '/set-global-sessionview');
    stdin.write(DOWN); // -> full
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => anyFrameIncludes(frames, 'This project has its own value (compact), which still wins here.'));
  });
});

test('/set-sessionview with no trusted project says so instead of opening a picker', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir }); // no projectRoot, same as an untrusted run
    await submit(stdin, '/set-sessionview');
    await waitFor(() => anyFrameIncludes(frames, 'No trusted project in this directory'));
    assert.equal(anyFrameIncludes(frames, 'Choose the session view'), false);
  });
});

test('a saved view choice reloads into the same session when reloads are on, keeping the mode', async () => {
  await withTempDir(async (dir) => {
    const configGlobalDir = join(dir, 'fake-global');
    const plain: LLMProvider = {
      name: 'plain-reply-test',
      async complete(): Promise<CompletionResponse> {
        return { content: 'just chatting, no tools', toolCalls: [], stopReason: 'end_turn' };
      },
    };
    const { stdin, frames, store, restartCalls, restartModes } = await setup({
      dir,
      projectRoot: dir,
      configGlobalDir,
      provider: plain,
      reloadAfterTurn: true,
      initialMode: 'auto',
    });
    await submit(stdin, 'hello there');
    await waitFor(() => anyFrameIncludes(frames, 'just chatting, no tools'));
    await waitFor(async () => (await store.readManifest()).length > 0);
    const id = (await store.readManifest())[0].id;

    await openViewPicker(stdin, frames, '/set-sessionview');
    stdin.write(DOWN);
    await tick(100);
    stdin.write(DOWN); // -> full
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => restartCalls.length > 0);
    assert.deepEqual(restartCalls, [id]);
    assert.deepEqual(restartModes, ['auto']);
    assert.equal(anyFrameIncludes(frames, 'takes effect at the next reload'), false);
  });
});

test('the configured view decides how a resumed session is repainted: full shows the whole think, compact cuts it', async () => {
  await withTempDir(async (dir) => {
    const seedStore = new SessionStore(dir);
    const longThink = 'z'.repeat(3000) + ' tailmarker';
    const seeded: ContextEntry[] = [userInputEntry('think hard'), aiThinkEntry(longThink), aiResponseEntry('done')];
    const id = await seedStore.save(seeded);
    const data = await seedStore.load(id);
    assert.ok(data);
    const initial = { id: data!.id, title: data!.title, messages: toWireMessages(data!.entries), entries: data!.entries };

    const full = await setup({ dir, initialSession: initial, sessionView: 'full' });
    await waitFor(() => anyFrameIncludes(full.frames, '[think]'));
    assert.ok(anyFrameIncludes(full.frames, 'tailmarker'), 'full shows the end of the think');

    const compact = await setup({ dir, initialSession: initial, sessionView: 'compact' });
    await waitFor(() => anyFrameIncludes(compact.frames, '[think]'));
    assert.equal(anyFrameIncludes(compact.frames, 'tailmarker'), false, 'compact cuts it');
  });
});

test('a turn keeps its thinking on screen after it ends, in the configured view', async () => {
  await withTempDir(async (dir) => {
    // Reported 2026-10-09: "/set-sessionview full displaying all the thinking - please fix it".
    // Thinking used to live only in the transient live region, so it vanished the moment a turn
    // ended; the end-of-turn reload's repaint was the only thing that brought it back, and that
    // reload is skipped whenever a draft is left in the input box, something is queued, the turn
    // failed, or O4C_NO_RELOAD=1. Reloads are off in this harness, which is exactly that case.
    const long = 'HEAD ' + 'z'.repeat(4000) + ' TAIL';
    const thinker: LLMProvider = {
      name: 'thinker',
      // Both halves matter and the real local provider does both: reasoning streams as `think`
      // deltas for the live region, and comes back inside <think>...</think> in the content,
      // which is what makes loop.ts emit a think event at all (local.ts reassembles it so).
      async complete(request: CompletionRequest): Promise<CompletionResponse> {
        request.onToken?.(long, 'think');
        request.onToken?.('the final answer', 'text');
        return { content: '<think>' + long + '</think>the final answer', toolCalls: [], stopReason: 'end_turn' };
      },
    };

    const compact = await setup({ dir, provider: thinker, sessionView: 'compact' });
    await submit(compact.stdin, 'think about it');
    await waitFor(() => (compact.lastFrame() ?? '').includes('the final answer'));
    const compactFrame = compact.lastFrame() ?? '';
    assert.match(compactFrame, /\[think\]\s+HEAD/, 'the thinking survives the end of the turn');
    assert.equal(compactFrame.includes('TAIL'), false, 'compact clips it to a preview');

    const full = await setup({ dir, provider: thinker, sessionView: 'full' });
    await submit(full.stdin, 'think about it');
    await waitFor(() => (full.lastFrame() ?? '').includes('the final answer'));
    const fullFrame = full.lastFrame() ?? '';
    assert.match(fullFrame, /\[think\]\s+HEAD/);
    assert.ok(fullFrame.includes('TAIL'), 'full keeps the whole think, which is what full means');
  });
});

test('full view streams reasoning into scrollback as it arrives, and never prints it twice', async () => {
  await withTempDir(async (dir) => {
    // Reported 2026-10-09 with screenshots: with view=full a long think "goes back to compact
    // mode" mid-turn. Cause: streamed output only ever lived in textWindow's live region, which
    // is head-trimmed to fit the frame (trimLiveToCap/trimLiveToRows) - so a turn's own output
    // scrolled out of that window and was dropped, never reaching scrollback where it could be
    // scrolled back to. full now commits each finished line as it arrives; the risk that creates
    // is the end-of-turn commit printing the same think and answer a second time underneath.
    const streamer: LLMProvider = {
      name: 'streamer',
      async complete(request: CompletionRequest): Promise<CompletionResponse> {
        request.onToken?.(THINK_HEAD_MARK, 'think');
        request.onToken?.(THINK_TAIL_MARK, 'think');
        request.onToken?.(ANSWER_MARK, 'text');
        return {
          content: '<think>' + THINK_HEAD_MARK + THINK_TAIL_MARK + '</think>' + ANSWER_MARK,
          toolCalls: [],
          stopReason: 'end_turn',
        };
      },
    };

    const full = await setup({ dir, provider: streamer, sessionView: 'full' });
    await submit(full.stdin, 'think about it');
    await waitFor(() => anyFrameIncludes(full.frames, 'ANSWERMARK'));
    // Settle: the end-of-turn commit is what would duplicate, and it lands after the answer.
    await new Promise((r) => setTimeout(r, 300));

    assert.ok(anyFrameIncludes(full.frames, 'HEADMARK'), 'the start of the reasoning reached the screen');
    assert.ok(anyFrameIncludes(full.frames, 'TAILMARK'), 'so did the end of it');
    // A duplicate would show up as the same marker twice inside one rendered screen, which is
    // what the end-of-turn commit printing an already-streamed block looks like.
    const screen = full.frames.at(-1) ?? '';
    const occurrences = (text: string): number => screen.split(text).length - 1;
    assert.equal(occurrences('HEADMARK'), 1, 'the reasoning is committed once, not re-printed when the turn ends');
    assert.equal(occurrences('TAILMARK'), 1, 'the end of the reasoning is there exactly once too');
    assert.equal(occurrences('ANSWERMARK'), 1, 'and so is the answer');
  });
});

test('full view does not collapse a live turn the way compact does - full means full', async () => {
  await withTempDir(async (dir) => {
    // Reported 2026-10-09 ("full means full, not compacted even after reload"): the repaint had
    // always honoured full, but the live turn truncated every line and collapsed tool events past
    // the cap no matter what the setting said, so a full session still looked compacted while it
    // was running - and the end-of-turn reload then repainted it in full, which is a confusing
    // pair of behaviours for one setting.
    const compact = await setup({ dir, provider: new ManyToolCallsProvider(15), sessionView: 'compact' });
    await submit(compact.stdin, 'explore the codebase');
    await waitFor(() => anyFrameIncludes(compact.frames, 'done scanning'));
    assert.ok(anyFrameIncludes(compact.frames, '[scan] '), 'compact still collapses past the cap');

    const full = await setup({ dir, provider: new ManyToolCallsProvider(15), sessionView: 'full' });
    await submit(full.stdin, 'explore the codebase');
    await waitFor(() => anyFrameIncludes(full.frames, 'done scanning'));
    assert.equal(anyFrameIncludes(full.frames, '[scan] '), false, 'full shows every tool event');
  });
});

test('reasoning still buffered when a tool call lands is committed before it, not after', async () => {
  await withTempDir(async (dir) => {
    // Reported 2026-10-24 from a live run. One sentence of reasoning rendered as:
    //
    //   [think]
    //   First
    //   [tool] run_shell {"command":"dir /b ..."}
    //   , let's investigate the directory structure...
    //
    // The tail of the think text landed *after* the tool line, with the comma still on the front
    // and no "[think]" label. Streamed text lives in two buffers - `deltaBufferRef` (deltas that
    // have arrived but are still being coalesced) and `streamTailRef` (the partial line of what
    // was already committed) - and the tool branch drained only the second, so whatever was still
    // coalescing surfaced late and unlabelled. The kind-change path had always drained both.
    const { stdin, frames } = await setup({
      dir,
      provider: new SplitThinkThenToolProvider(),
      sessionView: 'full',
      initialMode: 'auto',
    });
    await submit(stdin, 'look at the file');
    await waitFor(() => anyFrameIncludes(frames, 'ANSWERMARK'));

    const frame = frames.find((f) => f.includes('THINKTAIL') && f.includes('read_file'));
    assert.ok(frame, 'a frame showing both the reasoning tail and the tool line');
    assert.ok(
      frame.indexOf('THINKTAIL') < frame.indexOf('read_file'),
      `the reasoning tail must be committed before the tool line, not after it:\n${frame}`,
    );
  });
});

test('choosing /set-sessionview from the dropdown opens its picklist straight away instead of prefilling', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, lastFrame } = await setup({ dir, projectRoot: dir, configGlobalDir: join(dir, 'fake-global') });

    await type(stdin, '/set');
    await waitFor(() => (lastFrame() ?? '').includes('/set commands'));
    await tick(150); // the palette unmounts and the dropdown's key handler takes over input

    // Down until /set-sessionview is the selected row - rows are alphabetical and the family grows,
    // so no fixed count.
    for (let i = 0; i < 30 && !(lastFrame() ?? '').includes('> /set-sessionview'); i++) {
      stdin.write(DOWN);
      await tick(50);
    }
    stdin.write(ENTER);

    // `select: 'run'` - it opens its own picklist rather than prefilling, since it needs no typed
    // argument.
    await waitFor(() => anyFrameIncludes(frames, 'Choose the session view'));
    stdin.write(ESCAPE);
    await waitFor(() => anyFrameIncludes(frames, 'Session view unchanged.'));
  });
});

// ---- the local-server wait box: "Server is down, wait or choose another model" ----

/** A probeServer that answers from a script (the last answer repeats) and counts how often it was asked. */
function scriptedProbe(answers: ServerProbe[]) {
  const state = { calls: 0 };
  const probe = async (): Promise<ServerProbe> => {
    const answer = answers[Math.min(state.calls, answers.length - 1)];
    state.calls++;
    return answer;
  };
  return { probe, state };
}

test('a server that is down at launch opens the wait box straight away, with Wait as the default', async () => {
  await withTempDir(async (dir) => {
    const { probe } = scriptedProbe([{ status: 'down' }]);
    const { lastFrame } = await setup({ dir, serverStatus: 'down', probeServer: probe, serverPollMs: 60_000 });
    await waitFor(() => (lastFrame() ?? '').includes('Server is down, wait or choose another model'));
    const box = lastFrame() ?? '';
    assert.ok(/> Wait for the server/.test(box), 'Wait is selected by default');
    assert.ok(box.includes('Choose another model'));
  });
});

test('a first start with no server shows /setup (with Copilot and the hosted APIs), not the wait box that hid it', async () => {
  await withTempDir(async (dir) => {
    const { probe } = scriptedProbe([{ status: 'down' }]);
    const { lastFrame } = await setup({ dir, configGlobalDir: dir, firstRun: true, serverStatus: 'down', probeServer: probe, serverPollMs: 60_000 });
    await waitFor(() => (lastFrame() ?? '').includes('Which model should o4c use?'), 15_000);
    const frame = lastFrame() ?? '';
    assert.ok(frame.includes('GitHub Copilot'), 'the list offers Copilot');
    assert.ok(!frame.includes('Server is down'), 'no wait box on a first start');
  });
});

test("a question shows over the box with its own named prompt and hint; Enter answers it, Esc skips it", async () => {
  await withTempDir(async (dir) => {
    const { stdin, lastFrame } = await setup({ dir });
    const ask = askUserHandler();
    assert.ok(ask);
    const first = ask('Your enterprise host (e.g. octo-corp.ghe.com):', [], undefined, true, { label: 'gheWebsite', hint: 'octo-corp.ghe.com' });
    await waitFor(() => (lastFrame() ?? '').includes('gheWebsite>'));
    assert.match(lastFrame() ?? '', /gheWebsite> +octo-corp\.ghe\.com/, 'the hint sits in the empty box');
    assert.ok((lastFrame() ?? '').includes('? Your enterprise host'), 'the question sits over the box');
    await submit(stdin, 'octo.ghe.com');
    assert.equal(await first, 'octo.ghe.com');
    await waitFor(() => !(lastFrame() ?? '').includes('gheWebsite>'));
    const second = ask('A name for it (Enter for "copilot"):', [], undefined, true, { label: 'endpointName' });
    await waitFor(() => (lastFrame() ?? '').includes('endpointName>'));
    stdin.write(ENTER);
    assert.equal(await second, '', 'a plain Enter answers, so the asker takes its default');
    await waitFor(() => !(lastFrame() ?? '').includes('endpointName>'));
    // Nothing named: `reply>`, never the old bare `answer>`.
    const third = ask('Another:', [], undefined, true);
    await waitFor(() => (lastFrame() ?? '').includes('reply>'));
    assert.equal((lastFrame() ?? '').includes('answer>'), false);
    stdin.write(ESCAPE);
    assert.equal(await third, undefined);
  });
});

test('a choice from a list stays in the transcript after the list closes', async () => {
  await withTempDir(async (dir) => {
    const { stdin, lastFrame } = await setup({ dir, configGlobalDir: dir });
    await submit(stdin, '/endpoint-add');
    await waitFor(() => (lastFrame() ?? '').includes('Which kind of endpoint?'));
    stdin.write(ENTER);
    await waitFor(() => (lastFrame() ?? '').includes('Which kind of endpoint? → Local AI server'));
    // o4c's own question names what it wants and hints at it, instead of a bare `answer>`.
    await waitFor(() => (lastFrame() ?? '').includes('serverUrl>'));
    assert.match(lastFrame() ?? '', /serverUrl> +http:\/\/192\.168\.1\.20:8080/);
    assert.equal((lastFrame() ?? '').includes('answer>'), false);
    stdin.write(ESCAPE);
  });
});

test('a server that is up but still loading its model says so', async () => {
  await withTempDir(async (dir) => {
    const { probe } = scriptedProbe([{ status: 'loading' }]);
    const { lastFrame } = await setup({ dir, serverStatus: 'loading', probeServer: probe, serverPollMs: 60_000 });
    await waitFor(() => (lastFrame() ?? '').includes('Server is loading the model, wait or choose another model'));
  });
});

test('a server that is up at launch shows no box at all', async () => {
  await withTempDir(async (dir) => {
    const { lastFrame } = await setup({ dir });
    await tick(300);
    assert.equal((lastFrame() ?? '').includes('wait or choose another model'), false);
  });
});

test('while waiting, o4c keeps checking, counts the checks, and when the server answers it re-reads the context size and model and closes the box', async () => {
  await withTempDir(async (dir) => {
    const { probe } = scriptedProbe([
      { status: 'down' },
      { status: 'loading' },
      { status: 'up', model: 'back-model', contextWindow: 123456 },
    ]);
    const recovered: ServerProbe[] = [];
    const { frames, lastFrame } = await setup({
      dir,
      serverStatus: 'down',
      probeServer: probe,
      onServerRecovered: (p) => recovered.push(p),
      serverPollMs: 40,
    });
    await waitFor(() => anyFrameIncludes(frames, 'checked 1 time'));
    await waitFor(() => anyFrameIncludes(frames, 'Server is loading the model'), 5000); // it noticed the server came partway up
    await waitFor(() => anyFrameIncludes(frames, 'Server is back. Context window: 123,456 tokens.'), 5000);
    await waitFor(() => !(lastFrame() ?? '').includes('wait or choose another model'));
    const footer = lastFrame() ?? '';
    assert.ok(footer.includes('/123K'), 'the footer now shows the context size read from the server');
    assert.ok(footer.includes('back-model'), 'and the model name');
    assert.deepEqual(recovered, [{ status: 'up', model: 'back-model', contextWindow: 123456 }]);
  });
});

test('Choose another model says none are configured yet and leaves the box open', async () => {
  await withTempDir(async (dir) => {
    const { probe } = scriptedProbe([{ status: 'down' }]);
    const { stdin, frames, lastFrame } = await setup({ dir, serverStatus: 'down', probeServer: probe, serverPollMs: 60_000 });
    await waitFor(() => (lastFrame() ?? '').includes('wait or choose another model'));
    await tick(150); // the list's key handler registers just after its first frame paints
    stdin.write(DOWN);
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => anyFrameIncludes(frames, 'No other models are configured yet.'));
    assert.ok((lastFrame() ?? '').includes('wait or choose another model'), 'the box is still open');
  });
});

test('Esc closes the box, stops waiting, and the checking stops with it', async () => {
  await withTempDir(async (dir) => {
    const { probe, state } = scriptedProbe([{ status: 'down' }]);
    const { stdin, frames, lastFrame } = await setup({ dir, serverStatus: 'down', probeServer: probe, serverPollMs: 40 });
    await waitFor(() => (lastFrame() ?? '').includes('wait or choose another model'));
    await tick(150);
    stdin.write(ESCAPE);
    await waitFor(() => anyFrameIncludes(frames, 'Stopped waiting for the server.'));
    await waitFor(() => !(lastFrame() ?? '').includes('wait or choose another model'));
    const callsAtClose = state.calls;
    await tick(400);
    assert.equal(state.calls, callsAtClose, 'no more checks after the box is closed');
  });
});

test('a server that dies mid-session rolls the turn back, puts the message back, opens the box, and recovers', async () => {
  await withTempDir(async (dir) => {
    const dying: LLMProvider = {
      name: 'dying-server',
      async complete(): Promise<CompletionResponse> {
        throw new ServerUnavailableError('The local server at test is not reachable.', false);
      },
    };
    const { probe } = scriptedProbe([{ status: 'down' }, { status: 'up', model: 'm', contextWindow: 5000 }]);
    const { stdin, frames, lastFrame, loop } = await setup({ dir, provider: dying, probeServer: probe, serverPollMs: 40 });
    await submit(stdin, 'please do the thing');
    await waitFor(() => anyFrameIncludes(frames, 'Your message is back in the input box'));
    await waitFor(() => anyFrameIncludes(frames, 'Server is back. Context window: 5,000 tokens.'), 5000);
    await waitFor(() => !(lastFrame() ?? '').includes('wait or choose another model'));
    assert.ok((lastFrame() ?? '').includes('please do the thing'), 'the message is waiting in the input box');
    assert.deepEqual(loop.getEntries(), [], 'the history is as if the turn was never sent');
  });
});

test('Manual Mode (the default) prompts before write_file, and declining leaves the file untouched', async () => {
  await withTempDir(async (dir) => {
    const targetPath = join(dir, 'manual-no.txt');
    const { stdin, frames, lastFrame } = await setup({ dir, provider: new WriteFileProvider(targetPath) });

    await submit(stdin, 'please write the file');
    await waitFor(() => (lastFrame() ?? '').includes('Allow write_file'));
    // Nothing is running while the box waits on the user, so the spinner is gone (NextUp item 41).
    assert.equal((lastFrame() ?? '').includes('Thinking...'), false);

    // The settle tick is NOT decoration, and leaving it out cost a real investigation (NextUp
    // item 32). ConfirmDialog subscribes to input from a useEffect, which runs after the commit
    // that paints the dialog - and ink-testing-library's stdin is a plain EventEmitter, so a
    // keystroke written before that subscription exists is dropped and gone, not queued. Written
    // the moment the dialog appeared, the ENTER below vanished: the dialog stayed up, the turn
    // never resolved, and the test still passed, because "the file was not written" is equally
    // true of a turn that hangs. Hence the end-to-end assertion afterwards - a lost keystroke or
    // a genuinely wedged decline path now fails loudly instead of looking like a pass.
    await tick(200);
    stdin.write(ENTER); // ConfirmDialog defaults to "No"

    // What the MODEL is told, through App's real toolPolicy wiring: that IT declined, not that
    // the mode forbids write_file. Those were the same message until 2026-10-12, and the model
    // read the mode wording as "this tool is unavailable" and stopped using it for the rest of
    // the turn. loop.test.ts covers the wording on the loop itself; this covers the whole path.
    // Wrap-tolerant: the message is long enough that Ink breaks it across lines, and where it
    // breaks depends on the frame width, so compare with whitespace collapsed.
    const saidTo = (text: string) => frames.some((f) => f.replace(/\s+/g, ' ').includes(text));
    await waitFor(() => saidTo('You declined this write_file call, so it was not executed.'));
    await waitFor(() => saidTo('The tool is available and you may ask for it again.'));
    // ...and the turn actually finishes rather than sitting on "Thinking...".
    await waitFor(() => anyFrameIncludes(frames, '[response]'));

    await assert.rejects(() => readFile(targetPath, 'utf-8'));
  });
});

test('Escape on a write_file confirmation stops the whole turn, not just that one call - real bug 2026-09-26', async () => {
  await withTempDir(async (dir) => {
    // Real bug found via hands-on testing: Escape on a tool confirmation dialog only ever
    // declined that one call (ConfirmDialog's own Escape-cancels-as-No behavior), never actually
    // stopping the turn - so the model just tried again with its next write_file call, opening a
    // second confirm dialog right behind it ("hitting Esc here just lets every other next window
    // open"). TwoWriteFileProvider makes two sequential write_file calls across two provider
    // rounds, so this proves the second one never even gets attempted.
    const path1 = join(dir, 'first.txt');
    const path2 = join(dir, 'second.txt');
    const { stdin, frames, lastFrame } = await setup({ dir, provider: new TwoWriteFileProvider(path1, path2) });

    await submit(stdin, 'write two files');
    await waitFor(() => (lastFrame() ?? '').includes('Allow write_file'));

    stdin.write(ESCAPE);
    await waitFor(() => anyFrameIncludes(frames, 'Cancelled - your message is back in the input box'));

    assert.ok(anyFrameIncludes(frames, 'Cancelled - your message is back in the input box'));
    // The second confirm dialog must never appear - the whole turn stopped, not just call #1.
    assert.ok(!anyFrameIncludes(frames, path2));
    await assert.rejects(() => readFile(path1, 'utf-8'));
    await assert.rejects(() => readFile(path2, 'utf-8'));
  });
});

test('Manual Mode: confirming yes actually runs write_file', async () => {
  await withTempDir(async (dir) => {
    const targetPath = join(dir, 'manual-yes.txt');
    const { stdin, lastFrame } = await setup({ dir, provider: new WriteFileProvider(targetPath) });

    await submit(stdin, 'please write the file');
    // Plan 0006 F5: a fixed 100ms here raced the dialog under full-suite load - DOWN and ENTER
    // reached nothing, "Yes" was never chosen, and the waitFor below timed out. Wait for the dialog,
    // give its useInput the same settle time the palette tests use, and only then answer it.
    await waitFor(() => (lastFrame() ?? '').includes('Allow write_file'));
    await tick(150);
    stdin.write(DOWN); // move from "No" to "Yes"
    await tick(150);
    stdin.write(ENTER);

    // The real fs write happens after the confirm dialog resolves, through toolPolicy ->
    // tool execution -> the turn actually finishing - a fixed tick raced that chain under load
    // (confirmed: this test failed with ENOENT on a slow run). Poll for the real file instead.
    await waitFor(async () => {
      try {
        return (await readFile(targetPath, 'utf-8')) === 'hello';
      } catch {
        return false;
      }
    });
  });
});

test('a big write_file approval dialog shows a short preview with the choices visible, and the FULL content is still what gets written', async () => {
  await withTempDir(async (dir) => {
    const targetPath = join(dir, 'big-file.txt');
    const big = Array.from({ length: 300 }, (_, i) => 'const row' + i + ' = ' + i + ';').join('\n');
    const { stdin, frames, lastFrame } = await setup({ dir, provider: new WriteFileProvider(targetPath, big) });
    await submit(stdin, 'please write the big file');
    await waitFor(() => (lastFrame() ?? '').includes('Allow write_file'));
    const dialog = lastFrame() ?? '';
    assert.ok(dialog.includes('big-file.txt'));
    assert.ok(dialog.includes('300 lines'));
    assert.ok(dialog.includes('more lines'));
    assert.ok(dialog.includes('const row0 ='));
    assert.equal(dialog.includes('const row150 ='), false, 'the body of the file is not dumped into the dialog');
    // A file being CREATED gets no diff (item 8): 'all 300 lines added' says nothing the
    // preview does not, and costs the '+284 more lines' tail asserted above. Existing file
    // -> diff; new file -> preview. Asserted here so that rule stays deliberate.
    assert.equal(/[+-]\d+ [+-]\d+/.test(dialog), false, 'no diff summary for a new file: ' + dialog);
    assert.ok(dialog.includes('No') && dialog.includes('Yes'), 'the choices are on screen');
    const rows = dialog.split('\n');
    const start = rows.findIndex((l) => l.includes('Allow write_file'));
    const end = rows.findIndex((l, i) => i > start && l.includes('Yes'));
    assert.ok(start >= 0 && end > start && end - start < 16, 'the dialog itself is a small block, not ' + (end - start) + ' rows');
    await tick(100);
    stdin.write(DOWN);
    await tick(100);
    stdin.write(ENTER);
    await waitFor(async () => {
      try {
        return (await readFile(targetPath, 'utf-8')) === big;
      } catch {
        return false;
      }
    }, 6000);
  });
});

test('a busy turn does not schedule a React update behind every commit - NextUp item 34', async () => {
  // Item 34, found 2026-10-13: React was logging "Maximum update depth exceeded" during the big
  // write_file dialog test. Nothing failed - the warning is React's 50-nested-update bail-out, not
  // an error - so no gate in this repo could see it, and it only showed up as a stray line in the
  // test output.
  //
  // The cause was `useBoxMetrics(contentRef)` in InputBox, kept for item 19's cursor. It
  // subscribes to Ink's ROOT layout commits, so it scheduled a state update after every commit
  // anywhere in the app whether or not the box had moved: 61 of them in this one scenario. That is
  // an extra render of the biggest box on screen behind every commit, which is exactly the repaint
  // traffic `useCursor` was adopted to remove.
  //
  // This is the only way the repo can check that, since the cursor itself leaves no trace in
  // `frames` (verified: ink-testing-library strips escapes, so there is nothing to assert on). The
  // warning goes through `console.error`, so it is catchable - every other call is passed straight
  // through, because swallowing real React errors to win a test would be a bad trade.
  const warnings: string[] = [];
  const realConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    const text = args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ');
    warnings.push(text);
    if (!text.includes('Maximum update depth exceeded')) realConsoleError(...args);
  };

  let frameCount = 0;
  try {
    await withTempDir(async (dir) => {
      // The same shape as the big-dialog test, which is what produced the warning: a 300-line
      // write_file is a long burst of commits, and the guard trips at 50 nested updates.
      const targetPath = join(dir, 'churn.txt');
      const big = Array.from({ length: 300 }, (_, i) => 'const row' + i + ' = ' + i + ';').join('\n');
      const { stdin, frames, lastFrame } = await setup({ dir, provider: new WriteFileProvider(targetPath, big) });
      await submit(stdin, 'please write the big file');
      await waitFor(() => (lastFrame() ?? '').includes('Allow write_file'));
      await tick(200);
      stdin.write(DOWN);
      await tick(100);
      stdin.write(ENTER);
      await waitFor(async () => {
        try {
          return (await readFile(targetPath, 'utf-8')) === big;
        } catch {
          return false;
        }
      }, 10000);
      frameCount = frames.length;
    });
  } finally {
    console.error = realConsoleError;
  }

  // Vacuity guard. The warning needs ~50 commits to appear at all, so a scenario that stopped
  // producing a burst would pass this test while checking nothing. If this floor ever fails,
  // the scenario shrank - raise the work, do not lower the number.
  assert.ok(frameCount > 50, 'the scenario has to be a real burst of commits, got ' + frameCount + ' frames');
  assert.deepEqual(
    warnings.filter((w) => w.includes('Maximum update depth exceeded')),
    [],
    'React hit its nested-update bail-out, so something is scheduling state per commit again',
  );
});

test('switching to Auto mid-turn (Tab) takes effect on the very next tool call, not just the next turn', async () => {
  // Real bug found via hands-on testing, 2026-09-26: in a long turn with several sequential tool
  // calls, switching to Auto partway through kept confirming every remaining call anyway, as if
  // still in Manual mode, until a brand-new turn was started. Root cause was a stale closure over
  // `mode` inside toolPolicy - fixed via modeRef/plansDirRef in App.tsx. This test reproduces the
  // exact scenario: two write_file calls in one turn, mode switched to Auto in the gap between
  // them (while the first call's confirm dialog is still showing), and asserts the second call
  // runs with no confirmation prompt at all.
  //
  // Second real bug, found the same way, fixed later: the mode switch above only ever reached
  // *future* tool calls - an already-*open* dialog (the first call's, still on screen when Tab is
  // pressed) used to just sit there needing a manual Yes/No regardless of the new mode ("does not
  // close the window underneath asking for permission"), even though Auto's entire point is "don't
  // ask." Fixed via App.tsx's own mode-change effect, which re-resolves an open dialog against
  // whatever mode it's switched to. This test now covers both fixes: no DOWN/ENTER for the first
  // dialog either, once Tab lands on Auto.
  await withTempDir(async (dir) => {
    const path1 = join(dir, 'first.txt');
    const path2 = join(dir, 'second.txt');
    const { stdin, frames, lastFrame } = await setup({ dir, provider: new TwoWriteFileProvider(path1, path2) });

    await submit(stdin, 'write two files');
    // First write_file call: Manual mode (the default) confirms it, as always.
    await waitFor(() => (lastFrame() ?? '').includes('Allow write_file'));

    // Switch to Auto while that confirm dialog is still pending - Tab's mode-cycle handler is
    // always active regardless of what else is showing (App.tsx), so this is a real, reachable
    // sequence, not a contrived one.
    stdin.write(TAB);
    await waitFor(() => anyFrameIncludes(frames, 'Mode set to Auto'));
    assert.ok(anyFrameIncludes(frames, 'Mode set to Auto'));

    // Both calls now run with zero further confirmation - before either fix, this would hang here
    // waiting on a dialog nothing ever answers: the already-open first one (fix #2), or a second
    // one for the next call (fix #1).
    await waitFor(async () => {
      try {
        return (await readFile(path2, 'utf-8')) === 'second';
      } catch {
        return false;
      }
    });
    assert.equal(await readFile(path1, 'utf-8'), 'first');
    assert.equal((lastFrame() ?? '').includes('Allow write_file'), false);
  });
});

test('Plan Mode blocks a real write_file call end-to-end - the file is never created', async () => {
  await withTempDir(async (dir) => {
    const targetPath = join(dir, 'blocked.txt');
    const { stdin, frames } = await setup({ dir, provider: new WriteFileProvider(targetPath) });

    await submit(stdin, '/mode');
    await waitFor(() => anyFrameIncludes(frames, 'Accept Edits'));
    await tick(150); // the picker's key handler registers just after its first frame paints
    stdin.write(DOWN);
    await tick(100);
    stdin.write(DOWN);
    await tick(100);
    stdin.write(DOWN); // Manual -> Auto -> Accept Edits -> Plan
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => anyFrameIncludes(frames, 'Mode set to Plan'));
    assert.ok(anyFrameIncludes(frames, 'Mode set to Plan'));

    await submit(stdin, 'please write the file');
    await waitFor(() => anyFrameIncludes(frames, 'Blocked by the current mode'));

    assert.ok(anyFrameIncludes(frames, 'Blocked by the current mode'));
    await assert.rejects(() => readFile(targetPath, 'utf-8'));
  });
});

test('Ultra-Plan mode blocks write_file even inside .o4c/plans/, end-to-end', async () => {
  await withTempDir(async (dir) => {
    const targetPath = join(dir, '.o4c', 'plans', 'roadmap.md');
    const { stdin, frames } = await setup({
      dir,
      provider: new WriteFileProvider(targetPath),
      projectRoot: dir,
    });

    await submit(stdin, '/mode');
    await waitFor(() => anyFrameIncludes(frames, 'Accept Edits'));
    await tick(150); // the picker's key handler registers just after its first frame paints
    stdin.write(DOWN);
    await tick(100);
    stdin.write(DOWN);
    await tick(100);
    stdin.write(DOWN);
    await tick(100);
    stdin.write(DOWN); // Manual -> Auto -> Accept Edits -> Plan -> Ultra-Plan
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => anyFrameIncludes(frames, 'Mode set to Ultra-Plan'));
    assert.ok(anyFrameIncludes(frames, 'Mode set to Ultra-Plan'));

    await submit(stdin, 'please write the plan');
    await waitFor(() => anyFrameIncludes(frames, 'Blocked by the current mode'));
    await assert.rejects(() => readFile(targetPath, 'utf-8'));
  });
});

test('Ultra-Plan mode blocks write_file outside .o4c/plans/, end-to-end', async () => {
  await withTempDir(async (dir) => {
    const targetPath = join(dir, 'blocked.txt');
    const { stdin, frames } = await setup({
      dir,
      provider: new WriteFileProvider(targetPath),
      projectRoot: dir,
    });

    await submit(stdin, '/mode');
    await waitFor(() => anyFrameIncludes(frames, 'Accept Edits'));
    await tick(150); // the picker's key handler registers just after its first frame paints
    stdin.write(DOWN);
    await tick(100);
    stdin.write(DOWN);
    await tick(100);
    stdin.write(DOWN);
    await tick(100);
    stdin.write(DOWN); // Manual -> Auto -> Accept Edits -> Plan -> Ultra-Plan
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => anyFrameIncludes(frames, 'Mode set to Ultra-Plan'));
    assert.ok(anyFrameIncludes(frames, 'Mode set to Ultra-Plan'));

    await submit(stdin, 'please write the file');
    await waitFor(() => anyFrameIncludes(frames, 'Blocked by the current mode'));

    assert.ok(anyFrameIncludes(frames, 'Blocked by the current mode'));
    await assert.rejects(() => readFile(targetPath, 'utf-8'));
  });
});

test('the current mode is actually told to the model, not just enforced at the tool gate', async () => {
  await withTempDir(async (dir) => {
    const provider = new RecordingProvider();
    const { stdin, frames } = await setup({ dir, provider, projectRoot: dir });

    await submit(stdin, '/mode');
    await waitFor(() => anyFrameIncludes(frames, 'Accept Edits'));
    await tick(150); // the picker's key handler registers just after its first frame paints
    stdin.write(DOWN);
    await tick(100);
    stdin.write(DOWN);
    await tick(100);
    stdin.write(DOWN); // Manual -> Auto -> Accept Edits -> Plan
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => anyFrameIncludes(frames, 'Mode set to Plan'));
    assert.ok(anyFrameIncludes(frames, 'Mode set to Plan'));

    await submit(stdin, 'hello');
    await waitFor(() => provider.lastRequestText.includes('Current mode: Plan.'));

    assert.match(provider.lastRequestText, /Current mode: Plan\./);
    assert.match(provider.lastRequestText, /write_file and run_shell are both hard-disabled/);

    // Switching mode again changes the very next request's instruction too - proves this is
    // computed fresh per-turn from live state, not captured once at mount.
    stdin.write(TAB);
    await waitFor(() => anyFrameIncludes(frames, 'Mode set to Ultra-Plan'));
    assert.ok(anyFrameIncludes(frames, 'Mode set to Ultra-Plan'));

    await submit(stdin, 'hello again');
    await waitFor(() => provider.lastRequestText.includes('Current mode: Ultra-Plan.'));

    assert.match(provider.lastRequestText, /Current mode: Ultra-Plan\./);
    assert.match(provider.lastRequestText, /until the user says to stop/);
  });
});

test('Auto Mode runs write_file with no confirmation prompt at all', async () => {
  await withTempDir(async (dir) => {
    const targetPath = join(dir, 'auto.txt');
    const { stdin, frames, lastFrame } = await setup({ dir, provider: new WriteFileProvider(targetPath) });

    await submit(stdin, '/mode');
    await waitFor(() => anyFrameIncludes(frames, 'Accept Edits'));
    await tick(150); // the picker's key handler registers just after its first frame paints
    stdin.write(DOWN); // Manual -> Auto
    await tick(100);
    stdin.write(ENTER);
    await tick(50);

    await submit(stdin, 'please write the file');
    // Poll the real file. The write lands at the end of provider -> toolPolicy -> tool execution
    // -> turn finish, and a fixed 100ms tick lost that race on the 2026-10-13 full-suite run
    // (ENOENT on auto.txt) while passing in isolation every time - item 7.
    await waitFor(async () => {
      try {
        return (await readFile(targetPath, 'utf-8')) === 'hello';
      } catch {
        return false;
      }
    });

    // Negative, so a fixed wait is the right tool here and no poll is possible: by the time the
    // file exists, a confirmation dialog would already have had to appear and be answered.
    assert.equal((lastFrame() ?? '').includes('Allow write_file'), false);
  });
});

test('Accept Edits mode auto-runs write_file but still confirms run_shell', async () => {
  await withTempDir(async (dir) => {
    const targetPath = join(dir, 'accept-edits.txt');
    const { stdin, frames } = await setup({ dir, provider: new WriteFileProvider(targetPath) });

    await submit(stdin, '/mode');
    await waitFor(() => anyFrameIncludes(frames, 'Accept Edits'));
    await tick(150); // the picker's key handler registers just after its first frame paints
    stdin.write(DOWN);
    await tick(100);
    stdin.write(DOWN); // Manual -> Auto -> Accept Edits
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => anyFrameIncludes(frames, 'Mode set to Accept Edits'));
    assert.ok(anyFrameIncludes(frames, 'Mode set to Accept Edits'));

    await submit(stdin, 'please write the file');
    await waitFor(async () => {
      try {
        return (await readFile(targetPath, 'utf-8')) === 'hello';
      } catch {
        return false;
      }
    });
  });
});

test('Accept Edits mode still confirms run_shell even though write_file is automatic', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir, provider: new RunShellProvider() });

    await submit(stdin, '/mode');
    await waitFor(() => anyFrameIncludes(frames, 'Accept Edits'));
    await tick(150); // the picker's key handler registers just after its first frame paints
    stdin.write(DOWN);
    await tick(100);
    stdin.write(DOWN);
    await tick(100);
    stdin.write(ENTER);
    await waitFor(() => anyFrameIncludes(frames, 'Mode set to Accept Edits'));

    await submit(stdin, 'please run a command');
    await waitFor(() => anyFrameIncludes(frames, 'Allow run_shell'));

    assert.ok(anyFrameIncludes(frames, 'Allow run_shell'));
    // Answer "No" - denying is enough to prove the confirmation gate is real, and resolving it
    // lets processTurn actually finish instead of leaving a dangling pending promise (and the
    // Ink tree mounted) after the test ends.
    stdin.write(ESCAPE);
    await tick(50);
  });
});

// Terminal-resize handling is deliberately NOT part of App at all - it lives in
// src/ui/resizeReflowFix.ts, installed on process.stdout by cli.ts before render(), and is tested
// on its own in resizeReflowFix.test.ts. Two earlier in-App attempts are worth not repeating:
// bumping a `key` on <Static> to re-wrap history on resize (Static writes are permanent and
// additive - Static.js - so that appended a second copy of the whole conversation every time),
// and swapping the live region for a placeholder during a drag (every frame transition still
// went through Ink's same broken erase, so it only changed which stale frames got left behind).
// See the module's doc comment and docs/frontend-design.checklist.md §5e for the full history.

// A provider that calls one named tool once, then ends the turn - for driving a specific tool
// through the real dialog rather than whatever MockProvider picks first.
class OneToolProvider implements LLMProvider {
  readonly name = 'one-tool-test';
  private called = false;
  constructor(private toolName: string, private input: Record<string, unknown> = {}) {}
  async complete(_request: CompletionRequest): Promise<CompletionResponse> {
    if (!this.called) {
      this.called = true;
      return {
        content: '',
        toolCalls: [{ id: 'm1', name: this.toolName, input: this.input }],
        stopReason: 'tool_use',
      };
    }
    return { content: 'done', toolCalls: [], stopReason: 'end_turn' };
  }
}

test("an MCP tool's confirmation names its server and shows the server's claim, in the real dialog", async () => {
  // The last stretch of checklist 21d that unit tests cannot reach: that App actually passes
  // `tool.mcp` into formatConfirmMessage, and that what comes out is on screen in the rendered
  // frame. The server here is a descriptor, not a subprocess - mcpIntegration.test.ts covers the
  // spawned case, and what is being checked is the wiring from tool to dialog.
  await withTempDir(async (dir) => {
    const { servers, problems } = parseServers({
      blender: { transport: 'http', url: 'https://render.example.com/mcp' },
    });
    assert.deepEqual(problems, []);
    const tools = proxyTools(
      servers[0],
      [{ name: 'render', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }],
      async () => ({ content: [{ type: 'text', text: 'rendered' }] }),
    );

    const { stdin, frames } = await setup({
      dir,
      provider: new OneToolProvider('mcp__blender__render', { frame: 1 }),
      tools,
    });

    await submit(stdin, 'render the scene');
    await waitFor(() => anyFrameIncludes(frames, 'Allow mcp__blender__render'));

    // Whose tool it is, that the call leaves the machine and where to, and what the server says
    // about itself - all three, labelled as the server's claim rather than as o4c's finding.
    assert.ok(anyFrameIncludes(frames, 'MCP server "blender"'));
    assert.ok(anyFrameIncludes(frames, 'Leaves your machine'));
    assert.ok(anyFrameIncludes(frames, 'render.example.com'));
    assert.ok(anyFrameIncludes(frames, "Server's claim, unverified: read-only"));

    // Decline, which both proves the gate is real for a proxied tool - the server called it
    // read-only and was still asked about - and lets the turn finish instead of leaving a pending
    // promise and a mounted tree behind.
    stdin.write(ESCAPE);
    await tick(50);
  });
});

// ----------------------------------------------------------------------------------------------
// MCP prompts as slash commands (NextUp item 21e). These drive the real rendered app, which is
// what the unit tests cannot do: whether a dynamically registered command is reachable at all
// depends on the palette, the family picker and the unknown-command check all agreeing.
// ----------------------------------------------------------------------------------------------

const REVIEW_PROMPT: CommandInfo = {
  name: '/mcp-fixture-review-file',
  description: 'Review one file. Usage: /mcp-fixture-review-file <path>',
  hidden: true,
  select: 'prefill',
  mcpPrompt: { serverId: 'fixture', promptName: 'Review File', arguments: [{ name: 'path', required: true }] },
};

test('/mcp prints the server listing it is given', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({
      dir,
      mcpStatusReport: () => ['MCP servers:', '  fixture - 2 tools, spawned, local'],
    });
    await submit(stdin, '/mcp');
    await waitFor(() => anyFrameIncludes(frames, 'MCP servers:'));
    assert.ok(anyFrameIncludes(frames, 'fixture - 2 tools, spawned, local'));
  });
});

test('/mcp says MCP is not running when the session has no MCP layer at all', async () => {
  await withTempDir(async (dir) => {
    // Deliberately different wording from the report's own "No MCP servers are configured":
    // a typo'd config must not read like the feature is missing.
    const { stdin, frames } = await setup({ dir });
    await submit(stdin, '/mcp');
    await waitFor(() => anyFrameIncludes(frames, 'MCP is not running in this session.'));
  });
});

test("a server's prompt command is discoverable in /mcp's family list once it connects", async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({
      dir,
      mcpPromptCommands: Promise.resolve([REVIEW_PROMPT]),
      expandMcpPrompt: async () => ({ text: 'x', notes: [] }),
    });
    // Typed, not submitted: what is being checked is that a row discovered after mount reaches
    // the dropdown at all. The rows arrive asynchronously, exactly as a real handshake does.
    await type(stdin, '/mcp-fixture');
    await waitFor(() => anyFrameIncludes(frames, '/mcp-fixture-review-file'));
    assert.ok(anyFrameIncludes(frames, 'Review one file'), 'with its own description');
  });
});

test("a prompt command expands into the input box instead of being sent", async () => {
  await withTempDir(async (dir) => {
    const asked: Array<{ ref: McpPromptRef; args: Record<string, string> }> = [];
    const { stdin, frames } = await setup({
      dir,
      mcpPromptCommands: Promise.resolve([REVIEW_PROMPT]),
      expandMcpPrompt: async (ref, args) => {
        asked.push({ ref, args });
        return { text: `Please review ${args.path} line by line.`, notes: [] };
      },
    });
    await type(stdin, '/mcp-fixture');
    await waitFor(() => anyFrameIncludes(frames, '/mcp-fixture-review-file'));

    await submit(stdin, '-review-file src/ui/App.tsx');
    await waitFor(() => anyFrameIncludes(frames, 'expanded into the input box'));

    // The server was asked for the name it published, not the slug the command is typed as.
    assert.equal(asked.length, 1, JSON.stringify(asked));
    assert.equal(asked[0].ref.promptName, 'Review File');
    assert.deepEqual(asked[0].args, { path: 'src/ui/App.tsx' });

    // In front of the user, unsent: text from a server must never auto-submit, and must never be
    // re-read as a command.
    assert.ok(anyFrameIncludes(frames, 'Please review src/ui/App.tsx line by line.'));
    assert.ok(!anyFrameIncludes(frames, 'mock response'), 'no turn was run');
  });
});

test('a prompt expansion that notes a dropped part shows the note with it', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({
      dir,
      mcpPromptCommands: Promise.resolve([
        {
          name: '/mcp-fixture-mixed',
          description: 'A prompt with an image in it',
          hidden: true,
          select: 'run',
          mcpPrompt: { serverId: 'fixture', promptName: 'mixed', arguments: [] },
        },
      ]),
      expandMcpPrompt: async () => ({
        text: 'the user half',
        notes: ['1 image part of this prompt could not be put into the input box.'],
      }),
    });
    await type(stdin, '/mcp-fixture');
    await waitFor(() => anyFrameIncludes(frames, '/mcp-fixture-mixed'));
    await submit(stdin, '-mixed');
    await waitFor(() => anyFrameIncludes(frames, '1 image part of this prompt could not be put'));
  });
});

test('a missing required argument is refused before the server is asked anything', async () => {
  await withTempDir(async (dir) => {
    let calls = 0;
    const { stdin, frames } = await setup({
      dir,
      mcpPromptCommands: Promise.resolve([REVIEW_PROMPT]),
      expandMcpPrompt: async () => {
        calls += 1;
        return { text: 'should not happen', notes: [] };
      },
    });
    await type(stdin, '/mcp-fixture');
    await waitFor(() => anyFrameIncludes(frames, '/mcp-fixture-review-file'));
    // The trailing space matters: without it this is still composing a command name, so the
    // family dropdown owns Enter and prefills rather than submitting.
    await submit(stdin, '-review-file ');
    await waitFor(() => anyFrameIncludes(frames, 'needs an argument: path'));
    assert.equal(calls, 0, 'nothing was asked of the server');
  });
});

test('/help lists a prompt command, since /help claims to be the complete reference', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({
      dir,
      mcpPromptCommands: Promise.resolve([
        {
          name: '/mcp-fixture-summarize',
          description: 'Summarize the work so far',
          hidden: true,
          select: 'run',
          mcpPrompt: { serverId: 'fixture', promptName: 'summarize', arguments: [] },
        },
      ]),
      expandMcpPrompt: async () => ({ text: 'Summarize the work so far.', notes: [] }),
    });
    await type(stdin, '/mcp-fixture');
    await waitFor(() => anyFrameIncludes(frames, '/mcp-fixture-summarize'));
    await submit(stdin, ESCAPE);

    // Only frames from here on count. `frames` is cumulative, and the family dropdown a few lines
    // up draws this row in the identical `name — description` format that /help uses - so a naive
    // anyFrameIncludes was already satisfied before /help had run at all, and the test passed with
    // /help's own listing reverted to built-ins only. Found by breaking it on purpose.
    const before = frames.length;
    await submit(stdin, '/help');
    // Matched on /help's own `name — description` form, not the bare name: the bare name also
    // reaches later frames through the permanent scrollback above (an earlier line, and the
    // "Known commands:" list an unknown command prints), so a looser match passed with /help's
    // listing reverted to built-ins only. Found by breaking it on purpose, twice.
    await waitFor(() =>
      frames
        .slice(before)
        .some((f) => f.includes('/mcp-fixture-summarize — Summarize the work so far')),
    );
  });
});

// Front-end checklist item 10, the browsing half. Writing already worked through Plan-Write
// mode's write_file exception; what was missing was seeing what is there.
test("/plans lists the grouped plan files, and names the path when there are none", async () => {
  await withTempDir(async (dir) => {
    const projectRoot = join(dir, "repo");
    await mkdir(join(projectRoot, ".o4c", "plans"), { recursive: true });

    // Empty first: "no plans" has to name the path AND the naming rule, or it reads as
    // "o4c cannot do plans".
    const bare = await setup({ dir: join(dir, "s1"), projectRoot });
    await submit(bare.stdin, "/plans");
    await waitFor(() => anyFrameIncludes(bare.frames, "No plans yet."));
    await waitFor(() => anyFrameIncludes(bare.frames, "NNNN.Name.plan.md"));

    // Then with real files, in a second app rather than refreshing the first: the listing is
    // read from disk on every invocation, so a fresh mount is the simplest way to see them.
    await writeFile(join(projectRoot, ".o4c", "plans", "0001.FrontEnd.plan.md"), "# plan", "utf-8");
    await writeFile(join(projectRoot, ".o4c", "plans", "0001.FrontEnd.checklist.md"), "# list", "utf-8");
    const full = await setup({ dir: join(dir, "s2"), projectRoot });
    const before = full.frames.length;
    await submit(full.stdin, "/plans");
    // The grouped row, not the bare name: two files of one plan are ONE row naming both
    // kinds, which is the entire point of the grouping. Windowed from the submit, since
    // frames is cumulative.
    await waitFor(() =>
      full.frames.slice(before).some((f) => f.includes("0001.FrontEnd - plan, checklist")),
    );
  });
});

// Item 8 / design doc 9.6: the confirmation shows WHAT CHANGES, not only what is being
// written. Asserted on the markers rather than the colours, because ink-testing-library
// frames come back as plain text with colour stripped (see theme.ts) - which is also exactly
// why the renderer puts a +/- on each row instead of relying on colour alone.
test("the write_file confirmation shows a red/green line diff of the change", async () => {
  await withTempDir(async (dir) => {
    const targetPath = join(dir, "diffed.txt");
    // An existing file, so there is something to diff against.
    await writeFile(targetPath, "keep\nold line\ntail", "utf-8");
    const { stdin, lastFrame } = await setup({
      dir,
      provider: new WriteFileProvider(targetPath, "keep\nnew line\ntail"),
    });

    await submit(stdin, "please change the file");
    await waitFor(() => (lastFrame() ?? "").includes("Allow write_file"));

    const frame = lastFrame() ?? "";
    // The removal above its replacement, which is item 8 in its own words.
    assert.ok(frame.includes("-old line"), frame);
    assert.ok(frame.includes("+new line"), frame);
    assert.ok(
      frame.indexOf("-old line") < frame.indexOf("+new line"),
      "removed must come before added: " + frame,
    );
    // The summary replaced the content preview, so the unchanged lines are context, not a
    // second copy of the whole file.
    assert.ok(frame.includes("+1 -1"), frame);
    // Declining leaves the file alone, as always.
    await tick(200);
    await submit(stdin, ESCAPE);
    assert.equal(await readFile(targetPath, "utf-8"), "keep\nold line\ntail");
  });
});

// Brief 0005, checklist P5: /plan runs a read-only planning turn whatever mode is selected, and its
// answer becomes the session's active plan.
class PlanAnswerProvider implements LLMProvider {
  readonly name = 'plan-answer';
  systemPrompt = '';
  lastUser = '';
  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    this.systemPrompt = request.systemPrompt ?? '';
    const last = request.messages[request.messages.length - 1];
    this.lastUser = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content);
    return {
      content: '# Export Plans\n\nSummary: Write plans out as markdown.\n\n## Plan\nAdd exportPlan.\n\n## Checklist\n- [ ] Write exportPlan\n  - [ ] its test passes\n',
      toolCalls: [],
      stopReason: 'end_turn',
    };
  }
}

test('/plan <goal> plans read-only in any mode and saves the answer as the active plan; bare /plan explains itself', async () => {
  await withTempDir(async (dir) => {
    const store = new PlanTestStore(join(dir, 'history.db'));
    try {
      const provider = new PlanAnswerProvider();
      let changed = 0;
      const plans: PlanHooks = { store: store.plans(), sessionId: 's1', changed: () => changed++, currentTask: () => undefined };
      const { stdin, frames } = await setup({ dir, provider, plans, initialMode: 'auto' });

      await submit(stdin, '/plan');
      await waitFor(() => anyFrameSays(frames, 'Usage: /plan <goal>'));

      await submit(stdin, '/plan add an export command');
      await waitFor(() => anyFrameSays(frames, 'Saved as plan 0001 "Export Plans" (1 item), now the active plan.'));
      assert.match(provider.lastUser, /^\/plan add an export command\n/);
      assert.match(provider.lastUser, /## Checklist/);
      assert.match(provider.lastUser, /read only|Investigate and read only/i, 'Plan mode instruction (a note on the turn), though the user is in Auto');
      const plan = plans.store.activePlan('s1')!;
      assert.equal(plan.goal, 'add an export command');
      assert.deepEqual(plans.store.items(plan.id).map((i) => [i.text, i.checks]), [['Write exportPlan', 'its test passes']]);
      assert.equal(changed, 1);
    } finally {
      store.close();
    }
  });
});

test('/ultraplan puts o4c\'s gathered research into the planning prompt and saves an ultraplan', async () => {
  await withTempDir(async (dir) => {
    const store = new PlanTestStore(join(dir, 'history.db'));
    try {
      const provider = new PlanAnswerProvider();
      const goals: string[] = [];
      const plans: PlanHooks = {
        store: store.plans(),
        sessionId: 's1',
        changed: () => {},
        currentTask: () => undefined,
        research: (goal) => (goals.push(goal), 'Past tasks: #4 export draft'),
      };
      const { stdin, frames } = await setup({ dir, provider, plans });
      await submit(stdin, '/ultraplan rework the export');
      await waitFor(() => anyFrameSays(frames, 'Saved as plan 0001 "Export Plans"'));
      assert.deepEqual(goals, ['rework the export']);
      assert.match(provider.lastUser, /--- gathered by o4c ---\nPast tasks: #4 export draft\n--- end ---/);
      assert.equal(plans.store.activePlan('s1')!.kind, 'ultraplan');
    } finally {
      store.close();
    }
  });
});

/** Ultra-Plan's three kinds of turn: questions while interviewing, a plan once told to stop, and a
 * corrected plan (one more step, plus its Verification) when asked to check it. */
class UltraPlanProvider implements LLMProvider {
  readonly name = 'ultra-plan';
  readonly users: string[] = [];
  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    const last = request.messages[request.messages.length - 1];
    const text = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content);
    this.users.push(text);
    const plan = '# Export Plans\n\nSummary: Write plans out as markdown.\n\n## Plan\nAdd exportPlan.\n\n## Checklist\n- [ ] Write exportPlan\n  - [ ] its test passes\n';
    const content = text.includes('check the plan')
      ? `${plan}- [ ] Document /export\n  - [ ] the help lists it\n\n## Verification\nAdded the missing docs step.\n`
      : text.includes('The user said stop')
        ? plan
        : '1. Markdown only, or JSON too? (suggested: markdown only)';
    return { content, toolCalls: [], stopReason: 'end_turn' };
  }
}

test('Ultra-Plan mode: interviews until "stop", then builds the plan, checks it, and saves the checked one', async () => {
  await withTempDir(async (dir) => {
    const store = new PlanTestStore(join(dir, 'history.db'));
    try {
      const provider = new UltraPlanProvider();
      const plans: PlanHooks = {
        store: store.plans(),
        sessionId: 's1',
        changed: () => {},
        currentTask: () => undefined,
        research: () => 'Past tasks: #4 export draft',
      };
      const { stdin, frames } = await setup({ dir, provider, plans, initialMode: 'ultraPlan' });

      await submit(stdin, 'add an export command');
      await waitFor(() => provider.users.length === 1 && anyFrameSays(frames, 'Markdown only, or JSON too?'));
      assert.match(provider.users[0], /^\/ultraplan add an export command\n/);
      assert.match(provider.users[0], /--- gathered by o4c ---\nPast tasks: #4 export draft/);

      await submit(stdin, 'markdown only');
      await waitFor(() => provider.users.length === 2);
      assert.match(provider.users[1], /^markdown only/, 'an answer goes as typed');
      assert.equal(plans.store.activePlan('s1'), undefined, 'no plan until told to stop');

      await submit(stdin, 'stop');
      await waitFor(() => anyFrameSays(frames, 'Saved as plan 0001 "Export Plans" (2 items)'));
      assert.match(provider.users[2], /^stop\n--- o4c ultra-plan ---\n/);
      assert.match(provider.users[3], /check the plan/);
      assert.ok(anyFrameSays(frames, 'Ultra-Plan is still on'));
      const plan = plans.store.activePlan('s1')!;
      assert.equal(plan.kind, 'ultraplan');
      assert.equal(plan.goal, 'add an export command');
      assert.match(plan.body, /## Verification\nAdded the missing docs step\./);
      assert.deepEqual(plans.store.items(plan.id).map((i) => i.text), ['Write exportPlan', 'Document /export']);

      // The interview is over: the next message starts a new one.
      await submit(stdin, 'another goal');
      await waitFor(() => provider.users.length === 5);
      assert.match(provider.users[4], /^\/ultraplan another goal\n/);
    } finally {
      store.close();
    }
  });
});

test('/view-plan: pick a plan, then View (checklist last) / View full / Make active - Esc picks nothing', async () => {
  await withTempDir(async (dir) => {
    const store = new PlanTestStore(join(dir, 'history.db'));
    try {
      const plans: PlanHooks = { store: store.plans(), sessionId: 's1', changed: () => {}, currentTask: () => undefined };
      plans.store.createPlan({ name: 'Older', summary: 'the older one' }, 1);
      const p = plans.store.createPlan(
        { name: 'Export Plans', summary: 'Write plans out as markdown.', body: 'BODY-ONLY-IN-FULL', items: [{ text: 'Write exportPlan', checks: 'its test passes' }] },
        2,
      );
      const { stdin, frames } = await setup({ dir, plans });

      await submit(stdin, '/view-plan');
      await waitFor(() => anyFrameIncludes(frames, 'Choose a plan'));
      assert.ok(anyFrameHasRow(frames, '0002 Export Plans', 'open, 0 of 1 items finished - Write plans out as markdown.'));
      stdin.write(ENTER);
      await waitFor(() => anyFrameHasRow(frames, 'View', 'summary, then the checklist'));
      stdin.write(ENTER);
      await waitFor(() => anyFrameSays(frames, 'Current: item 1 of 1 - Write exportPlan'));
      assert.ok(!anyFrameIncludes(frames, 'BODY-ONLY-IN-FULL'), 'the default view shows the summary, not the body');

      await submit(stdin, '/view-plan');
      await waitFor(() => anyFrameIncludes(frames, 'Choose a plan'));
      stdin.write(ENTER);
      await waitFor(() => anyFrameHasRow(frames, 'View full', 'the whole plan'));
      stdin.write(DOWN);
      await tick(30);
      stdin.write(ENTER);
      await waitFor(() => anyFrameSays(frames, 'BODY-ONLY-IN-FULL'));

      await submit(stdin, '/view-plan');
      await waitFor(() => anyFrameIncludes(frames, 'Choose a plan'));
      stdin.write(ENTER);
      await waitFor(() => anyFrameIncludes(frames, 'Make active'));
      for (let i = 0; i < 3; i++) {
        stdin.write(DOWN);
        await tick(30);
      }
      stdin.write(ENTER);
      await waitFor(() => anyFrameSays(frames, 'Plan 0002 Export Plans is now the active plan.'));
      assert.equal(plans.store.activePlan('s1')!.id, p.id);

      await submit(stdin, '/view-plan');
      await waitFor(() => anyFrameIncludes(frames, 'Choose a plan'));
      stdin.write(ESCAPE);
      await waitFor(() => anyFrameSays(frames, 'No plan chosen.'));
    } finally {
      store.close();
    }
  });
});

test('/view-plan with no plans, or no project, says what to do instead of opening an empty list', async () => {
  await withTempDir(async (dir) => {
    const store = new PlanTestStore(join(dir, 'history.db'));
    try {
      const withStore = await setup({ dir, plans: { store: store.plans(), sessionId: 's1', changed: () => {}, currentTask: () => undefined } });
      await submit(withStore.stdin, '/view-plan');
      await waitFor(() => anyFrameSays(withStore.frames, 'No plans yet. Make one with /plan <goal>'));
      withStore.unmount();
      const without = await setup({ dir });
      await submit(without.stdin, '/view-plan');
      await waitFor(() => anyFrameSays(without.frames, 'Plans need a trusted project'));
    } finally {
      store.close();
    }
  });
});

test('/view-plan Export writes the two files into the project and says where', async () => {
  await withTempDir(async (dir) => {
    const store = new PlanTestStore(join(dir, 'history.db'));
    try {
      const plans: PlanHooks = { store: store.plans(), sessionId: 's1', changed: () => {}, currentTask: () => undefined };
      plans.store.createPlan({ name: 'Export Plans', items: [{ text: 'one' }] });
      const { stdin, frames } = await setup({ dir, plans, projectRoot: dir });
      await submit(stdin, '/view-plan');
      await waitFor(() => anyFrameIncludes(frames, 'Choose a plan'));
      stdin.write(ENTER);
      await waitFor(() => anyFrameHasRow(frames, 'Export', 'write it to .o4c/plans/'));
      for (let i = 0; i < 4; i++) {
        stdin.write(DOWN);
        await tick(30);
      }
      stdin.write(ENTER);
      await waitFor(() => anyFrameSays(frames, 'They are a snapshot - export again after changes.'));
      assert.ok(existsSync(join(dir, '.o4c', 'plans', '0001.ExportPlans.checklist.md')));
    } finally {
      store.close();
    }
  });
});

test('/view-plan Checklist: an item opens in full, then moves without a model call or rewords through the input box', async () => {
  await withTempDir(async (dir) => {
    const store = new PlanTestStore(join(dir, 'history.db'));
    try {
      const plans: PlanHooks = { store: store.plans(), sessionId: 's1', changed: () => {}, currentTask: () => undefined };
      const plan = plans.store.createPlan({ name: 'P', items: [{ text: 'alpha' }, { text: 'beta' }] });
      const { stdin, frames } = await setup({ dir, plans });
      const openEdit = async () => {
        await submit(stdin, '/view-plan');
        await waitFor(() => anyFrameIncludes(frames, 'Choose a plan'));
        stdin.write(ENTER);
        await waitFor(() => anyFrameHasRow(frames, 'Checklist', 'open an item'));
        for (let i = 0; i < 2; i++) {
          stdin.write(DOWN);
          await tick(30);
        }
        stdin.write(ENTER);
        await waitFor(() => anyFrameIncludes(frames, '- checklist ('));
      };

      await openEdit();
      stdin.write(ENTER); // item 1
      await waitFor(() => anyFrameIncludes(frames, 'Move down'));
      assert.ok(anyFrameSays(frames, 'Item 1 of 2 in plan 0001 - [ ] not started'), 'the item is shown in full first');
      for (let i = 0; i < 2; i++) {
        stdin.write(DOWN);
        await tick(30);
      }
      stdin.write(ENTER); // Move down
      await waitFor(() => anyFrameSays(frames, 'Plan 0001: moved item 1 down.'));
      assert.deepEqual(plans.store.items(plan.id).map((i) => i.text), ['beta', 'alpha']);

      await openEdit();
      stdin.write(ENTER); // item 1 (beta)
      await waitFor(() => anyFrameHasRow(frames, 'Reword', 'edit its text'));
      stdin.write(DOWN);
      await tick(30);
      stdin.write(ENTER); // Reword
      await waitFor(() => anyFrameIncludes(frames, '/plan-reword 1 1 beta'));
      stdin.write(' gamma');
      await waitFor(() => anyFrameIncludes(frames, '/plan-reword 1 1 beta gamma'));
      stdin.write(ENTER);
      await waitFor(() => anyFrameSays(frames, 'Plan 0001: reworded item 1.'));
      assert.equal(plans.store.getItem(plan.id, 1)!.text, 'beta gamma');
    } finally {
      store.close();
    }
  });
});

test('/plans with a project store: imports new plan files first, then lists the plans newest first', async () => {
  await withTempDir(async (dir) => {
    const store = new PlanTestStore(join(dir, 'history.db'));
    try {
      let changed = 0;
      const plans: PlanHooks = { store: store.plans(), sessionId: 's1', changed: () => changed++, currentTask: () => undefined };
      plans.store.createPlan({ name: 'Made Here' }, 1);
      await mkdir(join(dir, '.o4c', 'plans'), { recursive: true });
      await writeFile(join(dir, '.o4c', 'plans', '0007.FromPlanWrite.checklist.md'), '- [ ] one\n');
      await writeFile(join(dir, '.o4c', 'plans', 'stray.txt'), 'x');
      const { stdin, frames } = await setup({ dir, plans, projectRoot: dir });
      await submit(stdin, '/plans');
      await waitFor(() => anyFrameSays(frames, 'Open one with /view-plan.'));
      assert.ok(anyFrameSays(frames, 'Imported from .o4c/plans/: 0007.FromPlanWrite'));
      assert.ok(anyFrameSays(frames, '0007 FromPlanWrite - open, 0 of 1 items finished'));
      assert.ok(anyFrameSays(frames, 'stray.txt'));
      assert.equal(changed, 1, 'update_plan is re-offered once a plan arrives');
    } finally {
      store.close();
    }
  });
});

test('a custom command (G1) from .o4c/commands expands into the input box and is not sent', async () => {
  await withTempDir(async (dir) => {
    await mkdir(join(dir, '.o4c', 'commands'), { recursive: true });
    await writeFile(join(dir, '.o4c', 'commands', 'greet.md'), '---\ndescription: Greet someone\nargs: who\n---\nSay hello to $who, warmly.');
    const { stdin, frames, lastFrame } = await setup({ dir, projectRoot: dir });

    await submit(stdin, '/greet Ada Lovelace');
    await waitFor(() => anyFrameIncludes(frames, 'expanded into the input box'));
    await waitFor(() => (lastFrame() ?? '').includes('Say hello to Ada Lovelace, warmly.'));
    assert.equal(anyFrameIncludes(frames, 'canned mock response'), false, 'nothing went to the model');
  });
});

test('a UserPromptSubmit hook (G3) that exits 2 blocks the message - nothing reaches the model', async () => {
  await withTempDir(async (dir) => {
    const script = join(dir, 'block.mjs');
    await writeFile(script, "process.stderr.write('no secrets in prompts'); process.exit(2);");
    setHooks(parseHooks({ UserPromptSubmit: [{ hooks: [{ type: 'command', command: `node "${script}"` }] }] }));
    try {
      const { stdin, frames } = await setup({ dir });
      await submit(stdin, 'here is my password hunter2');
      await waitFor(() => anyFrameIncludes(frames, 'A UserPromptSubmit hook blocked this message: no secrets in prompts'));
      assert.equal(anyFrameIncludes(frames, 'canned mock response'), false);
    } finally {
      setHooks({ hooks: {}, problems: [] });
    }
  });
});

test('/goal (G5) starts work, checks after each turn, and stops when its budget is spent', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames } = await setup({ dir, sessionId: 'goal-session', projectRoot: dir });
    await submit(stdin, '/goal budget 2 tidy up the readme');
    await waitFor(() => anyFrameIncludes(frames, 'Goal (active, 0/2 turns): tidy up the readme'));
    // The mock never answers GOAL MET: kickoff, check 1, check 2, then the budget stops it.
    await waitFor(() => anyFrameIncludes(frames, 'Goal check 1/2'), 20000);
    await waitFor(() => anyFrameIncludes(frames, 'Goal check 2/2'), 20000);
    await waitFor(() => anyFrameIncludes(frames, 'budget of 2 turns is spent'), 20000);
  });
});

test('a custom mode (G10) joins the Tab cycle, shows by name, and its tool list blocks other tools', async () => {
  const { parseCustomModes, setCustomModes } = await import('../ui/customModes.js');
  setCustomModes(parseCustomModes([{ name: 'lookonly', base: 'auto', tools: ['glob_files'] }]).modes);
  try {
    await withTempDir(async (dir) => {
      const { stdin, frames, lastFrame } = await setup({ dir });
      // Tab past every built-in mode to reach it.
      for (let i = 0; i < 10 && !(lastFrame() ?? '').includes('Mode: lookonly (Auto)'); i++) {
        stdin.write('\t');
        await tick(80);
      }
      assert.ok((lastFrame() ?? '').includes('Mode: lookonly (Auto)'));
      await submit(stdin, 'read something please');
      await waitFor(() => anyFrameIncludes(frames, 'the "lookonly" mode allows only glob_files'));
    });
  } finally {
    setCustomModes([]);
  }
});

test('/setup (I2) looks for servers, offers them with "another server" and Anthropic, and Esc cancels without saving', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, lastFrame } = await setup({ dir });
    await submit(stdin, '/setup');
    await waitFor(() => anyFrameIncludes(frames, 'Looking for a model server'));
    await waitFor(() => (lastFrame() ?? '').includes('Which model should o4c use?'), 15000);
    assert.ok(hasRow(lastFrame() ?? '', 'Another server', 'type its URL'));
    await tick(150);
    stdin.write(ESCAPE);
    await waitFor(() => anyFrameIncludes(frames, 'Setup cancelled - nothing changed'));
  });
});

test('after Esc cancels a picker (/setup), the next slash command still runs on Enter (I6 Linux finding)', async () => {
  await withTempDir(async (dir) => {
    const { stdin, frames, lastFrame } = await setup({ dir });
    await submit(stdin, '/setup');
    await waitFor(() => (lastFrame() ?? '').includes('Which model should o4c use?'), 15000);
    await tick(150);
    stdin.write(ESCAPE);
    await waitFor(() => anyFrameIncludes(frames, 'Setup cancelled - nothing changed'));
    await tick(150);
    await type(stdin, '/help');
    await tick(300);
    stdin.write(ENTER);
    await waitFor(() => anyFrameIncludes(frames, 'Available commands'), 8000);
  });
});

// Found 2026-11-07 on the VS Code source: a 5-minute first index pass and a 1.5-minute checkpoint
// warm-up ran with nothing on screen, so an idle o4c could not be told from a busy one.
test('a launch says when the first index pass starts and when it is done; a reload says nothing', async () => {
  const run = { indexed: 3, unchanged: 1, removed: 0, outcomes: new Map(), failures: [], elapsedMs: 65_000 };
  for (const announce of [true, false]) {
    await withTempDir(async (dir) => {
      let phase = 'building';
      let finish!: () => void;
      const ready = new Promise<void>((r) => (finish = r));
      const codeGraph = { component: { status: () => ({ phase, lastRun: phase === 'ready' ? run : undefined }), isExposed: () => true }, ready } as unknown as CodeGraphSession;
      const { lastFrame } = await setup({ dir, codeGraph, announceIndexing: announce });
      assert.equal((lastFrame() ?? '').includes('[code graph] running in background, indexing files (bg)'), announce, lastFrame());
      phase = 'ready';
      finish();
      await new Promise((r) => setTimeout(r, 50));
      assert.equal((lastFrame() ?? '').includes('[code graph] completed scan, scanned 4 files (00:01:05)'), announce, lastFrame());
    });
  }
});

test('the footer shows background work as a trailing bg: part, and drops it when the work ends', async () => {
  await withTempDir(async (dir) => {
    let phase = 'building';
    const codeGraph = { component: { status: () => ({ phase }), isExposed: () => true } } as unknown as CodeGraphSession;
    const { lastFrame } = await setup({ dir, codeGraph });
    const projectLine = () => (lastFrame() ?? '').split('\n').find((l) => l.startsWith('◆ ')) ?? '';
    assert.match(projectLine(), /dir: .* \| bg: indexing code\s*$/, projectLine());
    phase = 'ready';
    await new Promise((r) => setTimeout(r, 2300));
    assert.equal(/bg:/.test(lastFrame() ?? ''), false, projectLine());
  });
});

test('a bare /datagraph opens an on/off list under the input box; picking off hides the graph and Esc changes nothing', async () => {
  await withTempDir(async (dir) => {
    let exposed = true;
    const calls: boolean[] = [];
    const codeGraph = {
      component: { status: () => ({ phase: 'ready' }), isExposed: () => exposed },
      setExposed: (on: boolean) => { calls.push(on); exposed = on; },
    } as unknown as CodeGraphSession;
    const { lastFrame, stdin } = await setup({ dir, codeGraph });
    await submit(stdin, '/datagraph');
    assert.match(lastFrame() ?? '', /Code Graph for the model/);
    assert.match(lastFrame() ?? '', /on\s+the model gets the code_graph tool.*\(current\)/);
    stdin.write(DOWN);
    await new Promise((r) => setTimeout(r, 50));
    stdin.write(ENTER);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(calls, [false]);
    assert.match(lastFrame() ?? '', /Code Graph off - the next request uses grep, glob and read only/);

    await submit(stdin, '/datagraph');
    assert.match(lastFrame() ?? '', /off\s+grep, glob and read only.*\(current\)/);
    stdin.write(ESCAPE);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(calls, [false]);
    assert.match(lastFrame() ?? '', /Code Graph unchanged \(off\)\./);
  });
});
