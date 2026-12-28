import type { CompletionRequest, CompletionResponse, LLMProvider, Message, ToolDefinition, Usage } from '../providers/types.js';
import { recoverTextToolCalls } from './textToolCalls.js';
import { checkArgs, resolveTool, unknownToolMessage } from './toolArgs.js';
import { supersededReadIds } from './supersededReads.js';
import { LoopGuard } from './loopGuard.js';
import { describeCacheBreak, diagnoseCacheBreak, type CacheBreak } from './cacheBreak.js';
import { ServerUnavailableError } from '../providers/types.js';
import type { Tool } from '../tools/types.js';
import { CoreRegistry, type CoreComponent, type SeamWarning } from './coreSeam.js';
import { slidingWindowControl, type SlidingWindowControl, type SlidingWindowOptions } from './slidingWindow.js';

const INITIAL_TOKEN_RATIO = 1.5;
const MIN_TOKEN_RATIO = 0.5;
const MAX_TOKEN_RATIO = 3;
/**
 * Absolute ceiling on what one response may generate, whatever the window size.
 *
 * Named because two places need the same number: the per-request `maxTokens` below, and the
 * `maxTokens` figure a `buildRequest` hook is told about. See the long comment at the request's
 * own `dynamicMaxTokens` for the two live incidents that produced this value.
 */
const MAX_RESPONSE_TOKENS = 32768;

import {
  CONTINUATION_TAG,
  aiCompactionEntry,
  fileActivity,
  aiPruneEntry,
  aiResponseEntry,
  systemNoticeEntry,
  aiThinkEntry,
  aiToolCallEntry,
  aiToolCallResponseEntry,
  estimateTextTokens,
  estimateTokens,
  splitThinkBlock,
  toWireMessages,
  userInputEntry,
  noteEntry,
  toolsSnapshotEntry,
  MODE_NOTE_TAG,
  type ContextEntry,
} from './contextEntry.js';
import {
  buildCompactionPrompt,
  buildSharedCompactionInstruction,
  SUMMARY_SCHEMA,
  findCutPoint,
  microCompactCutoffIndex,
  parseSummary,
  shouldCompact,
  compactionSettingsForWindow,
  DEFAULT_MICRO_COMPACT_RESERVE_TOKENS,
  type CompactionSettings,
} from './compaction.js';
import { createThinkTagStripper } from './streamFilter.js';
import { addPhases, RequestPhases, zeroPhases, type PhaseTimes } from './phaseTimer.js';
import type { ThinkLevel } from './thinkLevel.js';
import { NO_SPAN, type SpanHandle, type SpanKind, type TurnTracer } from './tracer.js';
import {
  OVERSIZED_TOOL_RESULT_MULTIPLE,
  maxToolOutputChars,
  maxToolOutputTokens,
  maxUserInputChars,
  spillToolOutput,
  truncateToolOutput,
  truncateUserInput,
} from '../tools/toolOutput.js';

export interface AgentEvent {
  type: 'text' | 'think' | 'tool_call' | 'tool_result' | 'compaction' | 'prune' | 'delta' | 'warning' | 'info' | 'tool_progress' | 'tool_output' | 'cache_break' | 'prefill_progress' | 'server_busy';
  text?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolOutput?: string;
  /** `'think'`/`'text'` only - whether this call's content already streamed live via 'delta'
   * events. A provider that doesn't implement `onToken` (optional on `LLMProvider`, e.g. a test
   * fake, or a real provider that hasn't added streaming yet) still needs its content to reach the
   * user somehow - consumers should only skip re-displaying 'think'/'text' when this is `true`;
   * otherwise this event is the *only* place that content ever shows up. */
  streamed?: boolean;
  /** `'delta'` only - whether this streamed chunk is reasoning ("think") or the final answer
   * ("text"), straight from the provider's own per-chunk signal (see `providers/types.ts`'s
   * `onToken` doc comment) via `createThinkTagStripper`. Lets the live UI label reasoning the
   * instant it starts streaming, not just after the fact. */
  kind?: 'think' | 'text';
  /** `'tool_progress'` only - how many characters of the tool call's arguments (`toolName`) have
   * streamed so far. A live-status signal like `'delta'`: not logged, not a transcript line. */
  chars?: number;
  /** `'prefill_progress'` only - live status like 'tool_progress', not logged. */
  prefill?: { total: number; cached: number; processed: number; timeMs: number };
}

/**
 * Whether the user's message rules out running anything ("Do not build, install, or run
 * anything", "don't run the tests", "without running it"). The verify nudge (B19) is skipped then:
 * found on the VS Code test 2026-11-07, where it asked the model to run something the prompt had
 * just forbidden and the model spent a step explaining why it would not.
 */
export function forbidsRunning(userMessage: string): boolean {
  return /\b(?:do\s+not|don'?t|never|no\s+need\s+to|without)\s+(?:build|run|test|execut|install|compil)/i.test(userMessage);
}

/** What to do when a turn reaches its step limit (plan 0006 B18). */
export type StepLimitChoice = 'continue' | 'summarize' | 'stop';

/** Tag on a user message injected mid-turn (C6). */
export const STEER_TAG = 'steer';

/** The two stand-ins for deferred MCP tools (D8). Fixed text, so the tool list never changes. */
export const LOAD_TOOLS = 'load_tools';
export const CALL_TOOL = 'call_tool';
export const DEFERRED_PROXY_DEFS: ToolDefinition[] = [
  {
    name: LOAD_TOOLS,
    description: 'Tools from connected MCP servers are not listed one by one here. Call with no arguments (or "search") to list them; with "names" to get their full schemas. Then use one with call_tool.',
    inputSchema: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' } }, search: { type: 'string' } } },
  },
  {
    name: CALL_TOOL,
    description: 'Run a tool listed by load_tools: "name" is the tool, "arguments" its arguments as its schema describes.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } }, required: ['name'] },
  },
];

/** A tool-policy answer; a decline may carry the user's reason, which the model is told (plan 0006 C2). */
export type PolicyAnswer = 'allow' | 'deny' | 'declined' | { verdict: 'declined' | 'deny'; reason: string };

export interface RunOptions {
  /**
   * Asked when the turn reaches `maxIterations` (B18): `continue` grants another block of steps,
   * `summarize` makes one last request with tools off for a summary of what is done and what is
   * left, `stop` ends with `MaxIterationsError` as before. Unset = `stop`.
   */
  onStepLimit?: (steps: number) => Promise<StepLimitChoice>;
  /**
   * When a turn ends after file changes with no command run since the last one, ask the model once
   * to check its work (plan 0006 B19). For autonomous runs - Auto mode and one-shot - where nobody
   * is watching each step.
   */
  verifyOnStop?: boolean;
  /**
   * Messages the user typed while this turn runs (plan 0006 C6), taken before each model step after
   * the first and given to the model as a user message - steering, not a new turn.
   */
  takeSteering?: () => string[];
  /** Caps how many provider round-trips a single `run()` call can make before giving up with
   * `MaxIterationsError`. Undefined (unset) falls back to 25. 0 or negative means "no cap at all"
   * - the same "0/negative disables it" convention `LocalProvider`'s connect/idle timeouts already
   * use (see local.ts's own doc comment) - for long, unattended tool-call chains (e.g. a local
   * model doing extended autonomous research/work) where 25 is nowhere near enough and there's no
   * natural cap to pick instead. Not actually unbounded in practice: `checkAborted()` still runs
   * every iteration and before every tool call, so Escape/Ctrl+C still stops it immediately, and
   * every provider/tool call already has its own independent timeout backstop (LocalProvider's
   * connect/idle timeouts, run_shell's own cap) - this only removes the *iteration-count* ceiling,
   * nothing else that could otherwise leave the process stuck. */
  maxIterations?: number;
  onEvent?: (event: AgentEvent) => void;
  images?: string[];
  /**
   * Called before executing each tool call - lets the caller (App.tsx, via the mode system in
   * src/ui/modePolicy.ts) allow or deny it. Omitted entirely, every tool call runs unconditionally
   * (existing callers/tests keep working exactly as before).
   *
   * `deny` and `declined` are kept apart on purpose, because the model reads the difference and
   * acts on it. `deny` means the MODE forbids this tool - a standing rule it should stop trying.
   * `declined` means the user said no to this one call - the tool exists and asking again may well
   * succeed. Both used to come back as `deny` and both reported "Blocked by the current mode",
   * which was not cosmetic: on 2026-10-12 a declined `run_shell` in Manual mode had the model
   * conclude "probably shell execution is disabled in this manual mode. I'll decide not to rely on
   * this", and it abandoned shell for the rest of the turn over one refused command.
   */
  toolPolicy?: (tool: Tool, input: Record<string, unknown>) => Promise<PolicyAnswer>;
  /** Called once per `ContextEntry` the instant it's appended during this `run()` call - §7's
   * infinite-context plugin (not built yet) is the intended subscriber, persisting the exact
   * object it's handed with no translation step (§5.1). Omitted entirely, entries are still
   * created and used to build requests as normal; there's just no listener (a no-op), matching
   * `toolPolicy`'s own optional-callback convention below. */
  onEntry?: (entry: ContextEntry) => void;
  /** Called once per completed provider round-trip - the main turn loop's own call and §2.3's
   * compaction summarization call alike - with the exact request sent and exact response
   * received, before any local post-processing (splitThinkBlock, etc.). The raw wire-level
   * transcript, for a full-context log distinct from the already-derived AgentEvent stream -
   * intended future consumer is the same infinite-context/compression work `onEntry` above is
   * for. Never called for a failed/aborted request. Omitted entirely, nothing extra happens. */
  onProviderCall?: (call: { request: CompletionRequest; response: CompletionResponse }) => void;
  /** Appended (with a blank-line separator) to the system prompt for this request only - lets the
   * caller (App.tsx, via `modePolicy.ts`'s `modeSystemPrompt()`) tell the model what its current
   * mode actually allows, so it behaves accordingly instead of only discovering a restriction
   * reactively via `toolPolicy` denying a call it already attempted. Per-request rather than baked
   * into the constructor's fixed `systemPrompt`, since the mode can change mid-session without
   * restarting `AgentLoop`. Omitted entirely, the system prompt is sent unchanged (existing
   * callers/tests keep working exactly as before). */
  modeInstruction?: string;
  /** How much reasoning this turn is allowed, from `/think` - passed straight through to every
   * request the turn makes (`providers/types.ts`'s `CompletionRequest.thinkLevel`), where each
   * provider translates it with `thinkLevel.ts`'s helpers. Per-run rather than constructor-level
   * for the same reason as `modeInstruction`: the level changes mid-session without restarting
   * `AgentLoop`. Omitted, providers fall back to whatever `config.json` configured, so existing
   * callers and tests behave exactly as before. */
  thinkLevel?: ThinkLevel;
  /** Lets the caller cancel this turn before the provider responds (e.g. the user pressed
   * Escape while the "Thinking..." spinner was showing). On abort, `run()` throws
   * `AbortedError` and rolls back everything this call appended to history, as if the turn had
   * never been sent. */
  signal?: AbortSignal;
  /** The active model's real max context size, in tokens - §2.3's real compaction (§2.3, see
   * `compaction.ts`) only ever runs when this is known, same "never guess" principle as the
   * status bar/`/context` display (both read the same opt-in `contextWindow` config key).
   * Omitted, compaction never triggers - existing callers/tests keep working exactly as before. */
  contextWindow?: number;
  /** Overrides `DEFAULT_COMPACTION_SETTINGS` - almost never needed, exposed mainly for tests to
   * exercise compaction without building enormous fixture logs. */
  compactionSettings?: CompactionSettings;
  /** Where an over-budget tool result's full text gets written before the version the model sees is
   * truncated (`toolOutputDirFor()` in `session/projectContext.ts`). Omitted, truncation still
   * happens - it has to, that's the actual bound - but the marker simply has no path to point at,
   * so the dropped middle is genuinely gone. Every real caller passes it; tests that don't care
   * about the spill file leave it unset. */
  toolOutputDir?: string;
}

/** Thrown when the loop exhausts its iteration budget without the model reaching a final answer. */
export class MaxIterationsError extends Error {
  constructor(public readonly maxIterations: number) {
    super(`stopped after ${maxIterations} iterations without a final answer`);
    this.name = 'MaxIterationsError';
  }
}

/** Thrown when `options.signal` is aborted mid-turn. Carries the original prompt back so the
 * caller (App.tsx) can restore it into the input box unchanged - conversation history for this
 * turn is rolled back in `run()` before this is thrown, as if the turn had never been sent. */
export class AbortedError extends Error {
  constructor(public readonly prompt: string) {
    super('turn cancelled by the user');
    this.name = 'AbortedError';
  }
}

export interface CumulativeUsage {
  inputTokens: number;
  outputTokens: number;
  /** Number of completion requests actually sent to the provider, not turns or tool calls. */
  requestCount: number;
  /** Sums of the cache/prefill/draft figures (plan 0006 A1), over the requests that reported them. */
  cachedTokens: number;
  processedPromptTokens: number;
  prefillMs: number;
  draftTokens: number;
  draftAccepted: number;
  /** Tokens spent thinking, summed over the requests that reported them. A subset of
   * `outputTokens`, so it must never be added to it - the footer shows it beside, not on top. */
  thinkTokens: number;
  /** The most recent response's usage, for `/context`'s "last request" line. */
  last?: Usage;
}

/**
 * Time constant of the live decode-rate average (`noteStreamedToken`). Long enough to ride over
 * speculative-decoding bursts and the 1.5 s repaint interval, short enough that a model genuinely
 * slowing down shows within a couple of seconds.
 */
const LIVE_RATE_TAU_MS = 2000;

/** No token for this long means nothing is streaming, so the last completed response's exact
 * figure is shown instead of an average of a stream that has stopped. */
const LIVE_RATE_IDLE_MS = 2000;

export function emptyUsage(): CumulativeUsage {
  return { inputTokens: 0, outputTokens: 0, requestCount: 0, cachedTokens: 0, processedPromptTokens: 0, prefillMs: 0, draftTokens: 0, draftAccepted: 0, thinkTokens: 0 };
}

/** Adds one response's usage into the running totals. */
export function addUsage(total: CumulativeUsage, usage: Usage | undefined): void {
  total.requestCount += 1;
  if (!usage) return;
  total.inputTokens += usage.inputTokens;
  total.outputTokens += usage.outputTokens;
  total.cachedTokens += usage.cachedTokens ?? 0;
  total.processedPromptTokens += usage.processedPromptTokens ?? 0;
  total.prefillMs += usage.prefillMs ?? 0;
  total.draftTokens += usage.draftTokens ?? 0;
  total.draftAccepted += usage.draftAccepted ?? 0;
  total.thinkTokens += usage.thinkTokens ?? 0;
  total.last = usage;
}

/**
 * The share of the context window at which this loop stops being passive: at or above it, the turn
 * pauses before sending, force-compacts toward 25% headroom, and now says so (front-end checklist
 * #13 - see `pauseAndCompactIfOverEighty`).
 *
 * Exported so the status bar can colour its own bar on the same number. The engine owns it, because
 * the engine is what acts on it - a UI that drew its warning line somewhere else would be telling
 * the user about a threshold that does not exist.
 */
export const CONTEXT_PRESSURE_RATIO = 0.8;

/**
 * How many times in a row a reply may be cut off at the output limit and continued before the turn
 * gives up. Five is deliberately generous - at a 8,192-token ceiling that is ~40,000 tokens of
 * continued output in one turn, far more than any real answer needs - because this is the backstop,
 * not the main guard. The main guard is the identical-reply check beside it, which catches the
 * livelock the moment it starts instead of after five wasted rounds.
 */
export const MAX_CUTOFF_CONTINUATIONS = 5;

export class AgentLoop {
  /** G3: told just before a compaction summarizes anything - the PreCompact hook. Never awaited. */
  onBeforeCompact?: (trigger: 'auto' | 'manual') => void;
  private entries: ContextEntry[] = [];
  /** id -> entry, kept in lockstep with `entries` (see `indexEntry()`/`deindexEntry()`) - O(1)
   * lookup for `tool_call_id` linkage, `is_correct` marking, and (once §2.3 compaction exists)
   * flipping `agent_visible` on the entries a summary replaces, instead of an O(n) array scan. */
  private entriesById = new Map<string, ContextEntry>();
  /** Running estimate of `entries` with `agent_visible !== false`, i.e. what `toWireMessages()`
   * would currently send - §2.3's eventual compaction trigger reads this. Maintained incrementally
   * (indexEntry/deindexEntry) so checking it every turn is O(1), not a rescan of the whole log. */
  private visibleTokenEstimate = 0;
  /**
   * Bumped whenever the visible entry set changes, so a cached request projection can tell whether
   * it is still current.
   *
   * A counter and not a timestamp, for the same reason `files.index_seq` is one in the Code Graph
   * store: `Date.now()` on Windows advances in steps of up to 16 ms, and two changes inside one
   * tick are exactly the case that has to be distinguishable.
   */
  private entryVersion = 0;
  /**
   * What the seam's `buildRequest` pipeline produced for the request about to go out, and its
   * token estimate - the thing the compaction triggers and the hard stop now measure.
   *
   * This closes the limitation `coreSeam.ts` recorded when the seam was built: the accounting used
   * to read `visibleTokenEstimate`, i.e. the whole visible history, rather than what a hook
   * actually returns. With a sliding window active that was not a cosmetic difference - compaction
   * would have fired on history the window had already dropped, spending an LLM call to destroy
   * detail that was not being sent anyway (and destroying the reversibility that is the point of
   * the window), while the pre-send hard stop would have refused requests that were in fact well
   * within the budget.
   *
   * Cached per entry version rather than recomputed per read, because a hook may be expensive - a
   * retrieval component runs a search - and the accounting reads the estimate up to six times in a
   * turn. `undefined` means "no hook is registered", in which case every reader falls back to
   * `visibleTokenEstimate` and the whole mechanism is inert. That is what makes this change a
   * provable no-op for every session that registers no request hook.
   */
  /** Created and registered by `setSlidingWindow` on first use - see there for why not earlier. */
  private slidingWindow: SlidingWindowControl | undefined;
  private requestProjection:
    | { readonly version: number; readonly entries: readonly ContextEntry[]; readonly estimate: number }
    | undefined;
  private usage: CumulativeUsage = emptyUsage();
  /** K3: span tracing, when the caller set a tracer (`setTracer`); the open turn's span while one runs. */
  private tracer: TurnTracer | undefined;
  private turnSpan: SpanHandle | undefined;
  /** The last main request and its prompt size, to tell the next one's cache miss apart from
   * normal reuse (plan 0006 A2). Per process: the first request after a per-turn reload has
   * nothing to compare against. */
  private lastMainRequest: CompletionRequest | undefined;
  private lastMainPromptTokens: number | undefined;
  private readonly cacheBreaks: CacheBreak[] = [];
  /**
   * The tool list sent to the model (plan 0006 A6), fixed between user turns. Undefined until the
   * first turn of a new session, restored from the history's last snapshot on a reload.
   */
  private wireDefs: ToolDefinition[] | undefined;
  /** Run tool calls the model wrote as text (B2); config `textToolCallRecovery`, default on. */
  textToolCallRecovery = true;
  /** Notice and stop circles within a turn (B16); config `loopGuard`, default on. */
  loopGuardEnabled = true;
  /**
   * Above this many MCP tools their schemas are not sent (plan 0006 D8): two fixed proxy tools
   * stand in - load_tools to see them, call_tool to use one. A tool list that never changes keeps
   * the cached prefix; 0 or negative = never defer. Config `deferToolsAbove`.
   */
  deferToolsAbove = 20;

  /** The MCP tools currently deferred (D8); empty when under the threshold. */
  private deferredTools(): Tool[] {
    const mcp = this.tools.filter((t) => t.name.startsWith('mcp__'));
    return this.deferToolsAbove > 0 && mcp.length > this.deferToolsAbove ? mcp : [];
  }

  /** load_tools (D8): the deferred tools as a list, or the full schemas of the ones named. */
  private loadToolsAnswer(input: Record<string, unknown>): string {
    const deferred = this.deferredTools();
    const names = Array.isArray(input.names) ? input.names.map(String) : [];
    const search = typeof input.search === 'string' ? input.search.toLowerCase() : '';
    if (names.length === 0) {
      const listed = deferred.filter((t) => !search || `${t.name} ${t.description}`.toLowerCase().includes(search));
      return listed.length
        ? `${listed.length} tool(s) - load the ones you need with load_tools {"names": [...]}, then use them with call_tool:\n${listed.map((t) => `- ${t.name}: ${t.description.split(/(?<=[.!?])\s/)[0]!.slice(0, 120)}`).join('\n')}`
        : 'No deferred tools match.';
    }
    const found = names.map((n) => deferred.find((t) => t.name === n) ?? resolveTool(n, deferred));
    return names
      .map((n, i) => {
        const t = found[i];
        return t ? JSON.stringify({ name: t.name, description: t.description, input_schema: t.inputSchema }) : `Error: no deferred tool named "${n}".`;
      })
      .join('\n');
  }
  /** Whether history holds a snapshot of `wireDefs` (loaded or written) - see `syncWireTools`. */
  private wireDefsRecorded = false;
  /** The real, API-reported prompt-token count from the most recent request, and what
   * `visibleTokenEstimate` was at that exact moment - together let `hybridPromptTokenEstimate()`
   * report `realCount + estimatedDelta` instead of re-estimating the whole history from scratch
   * every time (chars/4 is rough; anchoring on a real count and only estimating what's new since
   * bounds the error to just the newest content). Verified directly against real Claude Code's own
   * `tokenCountWithEstimation()` (`src/utils/tokens.ts`) - same technique, confirmed via source
   * read, not guessed - and Codex's `get_total_token_usage()`, both doing the same thing
   * independently. `undefined` until the first real response of the process's lifetime. */
  private lastRealPromptTokens: number | undefined;
  /**
   * The *projected* estimate at the moment of that real count - `visibleTokenEstimate` when no
   * request hook is registered, which is every session that does not turn one on.
   *
   * It has to be the projected figure rather than the visible one, or the delta would be measured
   * from a different baseline than it is added to: with a window active, `realCount` describes a
   * small request while the baseline described the whole history, and the difference is not a
   * delta of anything.
   */
  private baseEstimateAtLastRealCount = 0;
  /** This turn's prefill/think/answer split (`phaseTimer.ts`): the requests that finished, and the
   * one in flight. Kept after the turn ends - it is what the footer shows until the next one. */
  private turnPhases: PhaseTimes | undefined;
  private requestPhases: RequestPhases | undefined;
  /** Nesting of `run()`: a sub-agent's run on this loop is part of the outer turn, not a new one. */
  private runDepth = 0;
  /** Live decode rate while a response streams: an exponentially decayed token count over the
   * same decay of elapsed time, and when the last token arrived - see `noteStreamedToken()`.
   * Reset at the end of a response, so the server's exact figure wins. */
  private decayedTokens = 0;
  private decayedMs = 0;
  private lastTokenAt: number | undefined;
  /** Last reported decode rate, for the status bar - see `getTokensPerSecond()`. */
  private lastTokensPerSecond: number | undefined;
  /**
   * Real prompt tokens per plain chars/4 estimate, re-measured from every real response below.
   *
   * Calibrated against PHOEBE's own `/tokenize` on 2026-10-07, replacing an earlier unsourced note
   * here ("prose ~0.76, code-heavy ~1.9"). Two measurements, both on real run content rather than
   * synthetic text.
   *
   * Per content type, 30,000 chars each (chars per real token, so HIGHER means chars/4 over-counts):
   *   windows path listings 5.25   model output 4.38   reasoning 4.10   prose 3.99
   *   dense TypeScript 3.89        tool-call JSON args 3.10
   * Aggregate over 180,000 chars: 4.02 - chars/4 is a genuinely good average, but the spread is
   * 1.7x end to end, so any single ratio is a compromise between a directory listing and a JSON
   * tool call.
   *
   * Whole reconstructed requests, 56 samples within reachable sizes, two runs with opposite content
   * mixes: prose/reasoning-heavy ran 1.064-1.211 (mean 1.090), listing-heavy 0.976-1.090 (mean
   * 1.038). So chars/4 under-counts prose-dominated context by 6-21%, worst on small requests, and
   * slightly over-counts listing-dominated context.
   *
   * `INITIAL_TOKEN_RATIO` (1.5) is deliberately above that measured 1.211 worst case: it is the
   * only protection for the first request of a process, before any `usage.inputTokens` exists to
   * calibrate from, and that unadapted case is where the 2026-10-02 overflow happened. Lowering it
   * was considered against this data and rejected - it would trade real first-request margin for a
   * little less over-estimation on exactly one request. Everything after that request is governed by
   * the live recalibration below, which is also why `hardStopReserveTokens` does not need to cover
   * systematic drift: the suite's own `tool-heavy-drift-1.5` scenario runs a 50% under-count and
   * still peaks at 78-85% of the window with no overrun.
   */
  private tokenRatio = INITIAL_TOKEN_RATIO;

  constructor(
    private provider: LLMProvider,
    private tools: Tool[],
    private systemPrompt: string,
  ) {}

  /**
   * Work that must finish before the first turn is sent, and the notices it wants shown.
   *
   * Set by `registerPendingTools`; cleared the first time `run()` waits on it.
   */
  private pendingTools?: Promise<readonly string[]>;

  /**
   * Adds tools after construction.
   *
   * The one caller is the MCP host (`src/mcp/`), whose servers are connected in the background so
   * that a slow or broken one cannot delay the first frame. Appending rather than replacing on
   * purpose: the built-ins are already here and are not the host's business.
   *
   * Nothing caches the tool list, so this is safe at any time - `run()` builds `toolDefs` per turn
   * and `overheadTokenEstimate` recomputes per check. What it must NOT do is land in the middle of
   * a turn, since that turn's request has already told the model which tools exist; hence
   * `registerPendingTools` below, which makes the first turn wait instead.
   */
  /** The tools this loop offers right now (G4: a sub-agent picks its subset from these). */
  getTools(): readonly Tool[] {
    return this.tools;
  }

  addTools(tools: readonly Tool[]): void {
    this.tools.push(...tools);
  }

  /** The reverse of `addTools`, for a tool that is switched off (`/datagraph off`). Same timing rule. */
  removeTools(names: readonly string[]): void {
    this.tools = this.tools.filter((t) => !names.includes(t.name));
  }

  /**
   * Registers asynchronous tool discovery that the first turn must wait for.
   *
   * Without this, a session whose MCP servers are still connecting would send its first request
   * with only the built-in tools and the user would be told, convincingly, that the tool they
   * configured does not exist. Waiting at the top of `run()` rather than before `render()` is what
   * lets startup stay instant: the cost lands only if the user types faster than the servers
   * connect, and only once.
   *
   * The resolved strings are surfaced as `warning` events on that first turn - the existing
   * channel for "something is wrong and it must not just scroll away" (App.tsx keeps a permanent
   * record of these). Deliberately not printed to the terminal: by then Ink owns the screen, and
   * writing around it is the exact class of bug `stderr: 'pipe'` exists to prevent in `client.ts`.
   */
  registerPendingTools(ready: Promise<readonly string[]>): void {
    // A rejection here must never reach the turn. The MCP layer already reports per-server
    // failures as status rather than throwing, so this is the belt on top of those braces.
    this.pendingTools = ready.catch((error: unknown) => [
      `Tool discovery failed: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }

  /** The core tier's registered components - see `registerCore` and `coreSeam.ts`. */
  private readonly core = new CoreRegistry();

  /**
   * Registers a core-tier component (design doc §5.7).
   *
   * Post-construction and additive, the same shape as `addTools` above and for the same reason:
   * the loop is built before the session's components are, and nothing here caches across turns.
   * Registration order is the hook order - `coreSeam.ts` documents what that means - so the
   * caller is making a decision when it picks the sequence.
   *
   * Session-scoped rather than per-run (unlike `RunOptions`' own callbacks) because a component
   * owns state that outlives one turn: §4's store is the motivating case, and re-registering it
   * every turn would be the wrong lifetime.
   */
  registerCore(component: CoreComponent): void {
    this.core.register(component);
  }

  /** Names of the registered core components, in registration order. */
  coreComponentNames(): readonly string[] {
    return this.core.names;
  }

  /**
   * Turns the sliding context window on with these settings, or off with `undefined`.
   *
   * The component is registered **on first use**, not at construction, and that is a deliberate
   * trade rather than laziness. `hasRequestHooks()` is what lets a session with no core components
   * skip the projection pipeline entirely, and a window that is merely *available* must not cost
   * every session an entry-list pass per turn to find out it is switched off. The consequence is
   * that this component joins the pipeline after anything registered earlier in the session, which
   * matters only once a second request hook exists - and `registerCore`'s own documentation
   * already says the wiring order is a decision the wiring site makes.
   *
   * Nothing is mutated when it goes on or off: a window only changes what is *sent*, so turning it
   * off restores the full context on the next request. That is the property that makes it the
   * thing to roll back to, and it is why this is a one-line switch rather than an operation.
   */
  setSlidingWindow(options: SlidingWindowOptions | undefined): void {
    if (!this.slidingWindow) {
      if (!options) return; // Off and never used: nothing to register and nothing to turn off.
      this.slidingWindow = slidingWindowControl(options);
      this.registerCore(this.slidingWindow.component);
      return;
    }
    this.slidingWindow.set(options);
  }

  /** The live sliding-window settings, or `undefined` when it is off. */
  slidingWindowSettings(): SlidingWindowOptions | undefined {
    return this.slidingWindow?.current();
  }

  private indexEntry(entry: ContextEntry): void {
    // Every change to the entry set passes through here or through `deindexEntry` - including a
    // compaction flipping `agent_visible`, which does deindex/mutate/reindex precisely so this
    // bookkeeping stays correct - so this is the one place the version needs bumping.
    this.entryVersion++;
    this.entriesById.set(entry.id, entry);
    if (entry.agent_visible !== false) {
      this.visibleTokenEstimate += estimateTokens(entry);
    }
  }

  private deindexEntry(entry: ContextEntry): void {
    this.entryVersion++;
    this.entriesById.delete(entry.id);
    if (entry.agent_visible !== false) {
      this.visibleTokenEstimate -= estimateTokens(entry);
    }
  }

  /** Stores a UI-only note in history: saved with the session, never sent to the model or counted toward its context. */
  addNotice(content: string): void {
    this.appendEntry(systemNoticeEntry(content), () => {});
  }

  /** Clears conversation history and cumulative usage, starting a fresh session on the next `run()`. */
  reset(): void {
    this.entries = [];
    this.entriesById.clear();
    this.visibleTokenEstimate = 0;
    // Explicitly, because this drops the entries without deindexing them one by one.
    this.entryVersion++;
    this.usage = emptyUsage();
  }

  /** Conversation history projected to the provider wire format - see `toWireMessages()` in
   * `contextEntry.ts` (§5.1) for exactly how a response's own text/tool-call entries get
   * regrouped back into one assistant message. For anything needing the richer, untranslated
   * fields (timestamps, tags, tool-call linkage, etc.), use `getEntries()` instead. */
  getMessages(): readonly Message[] {
    return toWireMessages(this.entries);
  }

  /** Raw entry log so far - every user input, AI response, tool call, and tool result, in the
   * full `ContextEntry` shape (§5.1/§7.3), not just the wire-format projection. For debug/
   * inspection UIs and anything that needs more than `getMessages()`'s projection provides. */
  getEntries(): readonly ContextEntry[] {
    return this.entries;
  }

  /** Token usage accumulated across every provider request this session, as reported by the provider - not estimated (except MockProvider, which has no real tokenizer to ask). */
  getUsage(): Readonly<CumulativeUsage> {
    return this.usage;
  }

  /** Built-ins first, then MCP tools (`mcp__...`), each by name: connection order must never
   * reorder the list, since the order is part of the cached prompt. */
  private static sortDefs(defs: readonly ToolDefinition[]): ToolDefinition[] {
    const key = (d: ToolDefinition) => `${d.name.startsWith('mcp__') ? 1 : 0}${d.name}`;
    return [...defs].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  }

  /**
   * The tool list for this turn. It only changes here, at the start of a user turn, and only when
   * a tool was added or its schema changed - each change re-reads the whole context once, so it is
   * announced. A tool that went away (an MCP server that did not connect, `/datagraph off`) stays
   * listed and is refused if called: removing it would re-read the context for nothing.
   */
  private syncWireTools(onEvent: (event: AgentEvent) => void, onEntry: (entry: ContextEntry) => void): ToolDefinition[] {
    const deferred = new Set(this.deferredTools().map((t) => t.name));
    const active = [
      ...this.tools.filter((t) => !deferred.has(t.name)).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
      ...(deferred.size > 0 ? DEFERRED_PROXY_DEFS : []),
    ];
    const activeNames = new Set(active.map((d) => d.name));
    const kept = (this.wireDefs ?? []).filter((d) => !activeNames.has(d.name));
    const desired = AgentLoop.sortDefs([...active, ...kept]);
    const changed = this.wireDefs !== undefined && JSON.stringify(desired) !== JSON.stringify(this.wireDefs);
    if (changed) {
      const before = new Map(this.wireDefs!.map((d) => [d.name, JSON.stringify(d)]));
      const names = desired.filter((d) => before.get(d.name) !== JSON.stringify(d)).map((d) => d.name);
      onEvent({ type: 'info', text: `Tools changed (${names.join(', ')}) - this request re-reads the whole context once.` });
    }
    if (changed || this.wireDefs === undefined) this.wireDefs = desired;
    // Recorded only when a fresh process could not rebuild the same list on its own: MCP tools
    // (servers connect, or fail, differently each time) or a listed tool that is gone. Built-ins
    // alone rebuild identically, so they cost nothing in history.
    const needsRecord = kept.length > 0 || desired.some((d) => d.name.startsWith('mcp__'));
    if (needsRecord && (changed || !this.wireDefsRecorded)) {
      this.appendEntry(toolsSnapshotEntry(desired), onEntry);
      this.wireDefsRecorded = true;
    }
    return this.wireDefs!;
  }

  /** The newest visible note carrying `tag` - what the model last saw of it - if any. */
  private lastNote(tag: string): string | undefined {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i]!;
      if (e.type === 'user' && e.sub_type === 'note' && e.agent_visible !== false && e.tags?.includes(tag)) return e.content;
    }
    return undefined;
  }

  /** Ends the current request's thinking now (A17's "answer now" key). False when there is nothing
   * to end or the provider cannot. */
  endReasoning(): Promise<boolean> {
    return this.provider.endReasoning?.() ?? Promise.resolve(false);
  }

  /** The most recent prompt-cache breaks this process saw, newest last (at most 20). */
  getCacheBreaks(): readonly CacheBreak[] {
    return this.cacheBreaks;
  }

  /**
   * Counts a provider call made on this session's behalf outside the turn loop - `curated`'s two
   * pre-turn calls (NextUp item 23). They cost real tokens, and a footer that left them out would
   * understate exactly the type whose cost a user is deciding about.
   */
  countExternalCall(response: CompletionResponse): void {
    addUsage(this.usage, response.usage);
  }

  /** Estimated token size of exactly what `getMessages()`/`toWireMessages()` would send right now
   * (`agent_visible !== false` entries only) - the number §2.3's compaction trigger compares
   * against a model's `contextWindow`. O(1) - see `visibleTokenEstimate`. */
  getVisibleTokenEstimate(): number {
    return this.visibleTokenEstimate;
  }

  /**
   * Decode throughput in tokens/second: the live rate while a response is streaming, otherwise the
   * last completed response's own figure (llama-server's `timings.predicted_per_second` - decode
   * only, prefill excluded). `undefined` before anything has been generated.
   *
   * Two sources because they answer at different times. The server's figure is exact but only
   * arrives on the final chunk, so for the whole of a turn - the part worth watching - there is
   * nothing to show but the previous turn's. That is what made the footer sit at a flat `0`.
   * Between turns the completed figure is kept rather than decaying to zero: nothing is being
   * generated, and `0 t/s` reads as stalled rather than idle.
   *
   * Display-only: nothing in the loop reads it.
   */
  getTokensPerSecond(now = Date.now()): number | undefined {
    const live = this.lastTokenAt !== undefined && now - this.lastTokenAt <= LIVE_RATE_IDLE_MS;
    if (live && this.decayedMs > 0) return (this.decayedTokens / this.decayedMs) * 1000;
    return this.lastTokensPerSecond;
  }

  /**
   * Folds one streamed delta into the live rate, as an exponential moving average over
   * `LIVE_RATE_TAU_MS`.
   *
   * Decayed tokens divided by decayed time, rather than an average of the per-token rates
   * (`1000 / gap`). Averaging those is a harmonic-mean error that bursts expose badly: a burst of
   * four 5 ms gaps contributes four samples of 200 t/s and the 185 ms pause after it only one of
   * 5 t/s, so the average reports several times the real throughput. Measured on the first
   * attempt here: a stream whose true rate was 20 t/s read 86. Counting tokens over time is
   * unbiased by construction, because that is the definition of the figure.
   *
   * Averaged rather than a "tokens in the last second" window because the screen repaints at most
   * every DELTA_FLUSH_MS (1.5 s), so a one-second window would be sampled less often than it
   * measures, and speculative decoding (llama.cpp MTP) delivers tokens in bursts, so a short
   * window reads either a burst or the gap after it and swings between the two.
   *
   * One delta is counted as one token. True for ordinary streaming; a provider that batches would
   * read low until the response completes and the server's exact figure replaces this.
   */
  private noteStreamedToken(now = Date.now()): void {
    const previous = this.lastTokenAt;
    this.lastTokenAt = now;
    if (previous === undefined) return; // The first token times nothing; it starts the clock.
    const gap = now - previous;
    if (gap < 0) return; // A clock that went backwards measures nothing useful.
    const decay = Math.exp(-gap / LIVE_RATE_TAU_MS);
    this.decayedTokens = this.decayedTokens * decay + 1;
    this.decayedMs = this.decayedMs * decay + gap;
  }

  /** The current turn's prefill/think/answer time, including the request still running, or the last
   * turn's once it has ended. Undefined before this process has sent a turn's first request. */
  getTurnPhases(now = Date.now()): PhaseTimes | undefined {
    if (!this.turnPhases) return undefined;
    return this.requestPhases ? addPhases(this.turnPhases, this.requestPhases.times(now)) : this.turnPhases;
  }

  private endRequestPhases(serverPrefillMs?: number): void {
    const phases = this.requestPhases;
    if (!phases) return;
    this.requestPhases = undefined;
    phases.end(Date.now(), serverPrefillMs);
    this.turnPhases = addPhases(this.turnPhases ?? zeroPhases(), phases.times(Date.now()));
  }

  /**
   * Replaces in-memory history with a previously-saved session's entries (for /resume).
   * Cumulative usage resets to zero - it tracks this process's own request activity, not a
   * lifetime total for the session, so there's nothing real to restore it to.
   */
  loadEntries(entries: readonly ContextEntry[]): void {
    this.entries = [...entries];
    this.entriesById = new Map();
    this.visibleTokenEstimate = 0;
    // Explicitly: loading an empty session indexes nothing, so the loop below would not bump it.
    this.entryVersion++;
    for (const entry of this.entries) this.indexEntry(entry);
    this.usage = emptyUsage();
    // The tool list this session was being sent (A6), so a reload sends the same one.
    this.wireDefs = undefined;
    this.wireDefsRecorded = false;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i]!;
      if (e.type === 'system' && e.sub_type === 'tools') {
        try {
          this.wireDefs = JSON.parse(e.content) as ToolDefinition[];
          this.wireDefsRecorded = true;
        } catch {
          // A damaged snapshot only costs one re-read when the next turn records a fresh one.
        }
        break;
      }
    }
  }

  private appendEntry(entry: ContextEntry, onEntry: (entry: ContextEntry) => void): void {
    this.entries.push(entry);
    this.indexEntry(entry);
    onEntry(entry);
  }

  /** Truncates `entries` back to `length`, undoing `indexEntry()`'s bookkeeping for everything
   * removed - the rollback path both abort branches in `run()` use, kept in one place so the map/
   * token-estimate invariant can't drift out of sync with a bare `entries.length = n` at a second
   * call site. */
  private rollbackTo(length: number): void {
    for (const entry of this.entries.splice(length)) {
      this.deindexEntry(entry);
    }
  }

  /**
   * Frees the heavy payload of an entry the instant compaction/MicroCompact hides it from the
   * agent. Hidden entries are dropped from `toWireMessages()` (nothing ever resends them), the
   * UI already displayed them at append time, and the untruncated record already exists on disk
   * (run log + full-context log), so their in-memory bytes are pure dead weight for the rest of
   * the process's life - the unbounded accumulator behind the long-session RSS climb: compaction
   * hid them from the *model* but never from the *heap* (a pruned 10 MB tool output stayed
   * resident until the process died). Only already-hidden entries are touched here; a
   * still-visible entry must keep its full content because it may be resent this very turn.
   * The signature/redacted-thinking replay data goes with it - replay only ever reads visible
   * think entries (see `toWireMessages()`'s own `agent_visible` skip). Session persistence is
   * the one consumer that sees the placeholder, by design: the session file is the working
   * /resume state, not the record (that's the run/full-context logs' job), and a resumed
   * process re-indexes the placeholder at its (tiny) new size with nothing to lose - the entry
   * stays `agent_visible=false`, so it stays out of the wire either way.
   */
  private releaseEntryContent(entry: ContextEntry): void {
    // User text is never released. Releasing is irreversible - the content is overwritten in place,
    // and the session file is written from these same entries, so afterwards no copy exists outside
    // the run log. For AI/tool entries that is an accepted trade (a summary stands in for them, and
    // a tool call can be re-run), but a user message is the one thing in the log that cannot be
    // reconstructed or re-derived at any price. Real failure, 2026-10-07: the task prompt of a
    // 180-section run was hidden AND released by the 13th compaction, leaving
    // `[input content released from memory after compaction]` at index 0 - the model lost its own
    // instructions, spent its output budget reading o4c's own logs trying to reverse-engineer them,
    // and every later compaction summarized placeholders instead of history. Hiding a user turn is
    // still allowed (see `pinnedEntryId()` for the one that cannot even be hidden); only the
    // destruction is forbidden, so a hidden user turn can still seed a later summary and still
    // reaches disk intact.
    if (entry.type === 'user') return;
    if (entry.content.length <= 256) return;
    entry.content = `[${entry.sub_type} content released from memory after compaction]`;
    entry.thinking_signature = undefined;
    entry.redacted_thinking = undefined;
    entry.images = undefined;
  }

  /**
   * Real gap found via direct probe (`tmp.tmp/probe-compaction.ts` scenario E): the compaction
   * trigger only ever read `visibleTokenEstimate` (entry content alone) - but every real request
   * this turn sends also carries the system prompt (plus any `modeInstruction`) and every tool's
   * full JSON schema, identical on every single call, none of which was in the estimate. The
   * trigger therefore fired later than the true request size, eating into `reserveTokens`' own
   * margin - the one thing it exists to protect. Computed fresh on every check rather than cached:
   * `modeInstruction` is per-request and can differ turn to turn, and `tools` itself can grow once
   * after construction (see `addTools` - MCP servers connect in the background), so a value cached
   * at construction would under-count every turn after they arrive.
   */
  private overheadTokenEstimate(modeInstruction?: string): number {
    // The mode note is in history now (counted with it), but a turn's estimate is taken before the
    // note is appended, so it is still added here - a few dozen tokens, counted once.
    const systemPromptForRequest = modeInstruction ? `${this.systemPrompt}\n\n${modeInstruction}` : this.systemPrompt;
    const toolDefsJson = JSON.stringify(
      this.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    );
    return estimateTextTokens(systemPromptForRequest) + estimateTextTokens(toolDefsJson);
  }

  /** Real bug found via direct reproduction (2026-10-02): a pure chars/4 estimate was off by just
   * enough (57346 vs a 57344 hard limit - 2 tokens) to let a request through that the server then
   * rejected outright. Anchors on the last real `usage.inputTokens` (when we have one) and adds
   * only the estimated delta since then, instead of re-estimating the whole visible history from
   * scratch - see the `lastRealPromptTokens` field's own doc comment for where this technique is
   * verified from. Falls back to the plain estimate (history + overhead) before the first real
   * response of the process's lifetime. */
  private hybridPromptTokenEstimate(modeInstruction?: string): number {
    const base = this.baseTokenEstimate();
    if (this.lastRealPromptTokens !== undefined) {
      const delta = base - this.baseEstimateAtLastRealCount;
      // Only growth is scaled up, and never below 1x: a shrink (compaction) stays at chars/4, which keeps the estimate high.
      return this.lastRealPromptTokens + Math.ceil(delta > 0 ? Math.max(1, this.tokenRatio) * delta : delta);
    }
    return Math.ceil(this.tokenRatio * (base + this.overheadTokenEstimate(modeInstruction)));
  }

  /**
   * The entry-content estimate every other figure is built from: the seam's projection when a
   * request hook is registered, and the whole visible history otherwise.
   *
   * Synchronous on purpose. `maybeMicroCompact` is deliberately synchronous - having no provider
   * call to make is the entire point of that tier - so the projection is refreshed explicitly by
   * `refreshRequestProjection()` at the few points in `run()` where the entry set may have moved,
   * and read without awaiting everywhere else.
   */
  private baseTokenEstimate(): number {
    return this.requestProjection?.version === this.entryVersion
      ? this.requestProjection.estimate
      : this.visibleTokenEstimate;
  }

  /**
   * Runs the seam's `buildRequest` pipeline and caches the result for this entry version.
   *
   * Called before the accounting reads anything, again after a compaction has moved the entries,
   * and once per provider round-trip - so a turn with no compaction runs the pipeline exactly once
   * per request, which is what it did before this existed.
   *
   * The `maxTokens` a hook is told about is the per-response **ceiling**, not the value the request
   * will carry. The real figure depends on the prompt estimate, which depends on the projection,
   * which is what is being computed here; and of the two ways out of that circle, telling a hook
   * the largest generation budget it might face is the conservative one, because a hook budgeting
   * its own injections against `contextWindow - maxTokens` must assume the worst case for output
   * rather than the best.
   */
  private async refreshRequestProjection(
    options: { contextWindow?: number },
    warn: SeamWarning,
    beforeNewMessage = false,
    info?: (text: string) => void,
  ): Promise<void> {
    if (!this.core.hasRequestHooks()) {
      this.requestProjection = undefined;
      return;
    }
    if (this.requestProjection?.version === this.entryVersion) return;

    const version = this.entryVersion;
    const entries = await this.core.buildEntries(
      {
        entries: this.entries,
        contextWindow: options.contextWindow,
        maxTokens: options.contextWindow
          ? Math.min(MAX_RESPONSE_TOKENS, Math.floor(options.contextWindow / 4))
          : undefined,
        tokenRatio: this.tokenRatio,
        beforeNewMessage,
        info,
      },
      warn,
    );
    let estimate = 0;
    for (const entry of entries) {
      if (entry.agent_visible !== false) estimate += estimateTokens(entry);
    }
    // Stamped with the version captured *before* the await: a hook is async, and an entry appended
    // while it ran would make this projection describe a list that no longer exists. Stamping it
    // old means the next read recomputes instead of trusting it, which is the safe direction.
    this.requestProjection = { version, entries, estimate };
  }

  /**
   * The one bound on how much a single tool result may add to context - see `tools/toolOutput.ts`
   * for the budget and the two real runs that made it necessary (one `dir /s /b` result of
   * 11,370,857 chars, ~15x a 229,376-token window, in one entry).
   *
   * Deliberately here, at the single call site every tool result passes through, rather than inside
   * each tool: this covers `run_shell`, `read_file`, every future tool, and the hand-built
   * "no tool registered"/"Blocked by the current mode" strings, without any of them having to
   * remember. The individual tools still bound themselves where they cheaply can (`run_shell`'s
   * `maxBuffer`, `glob`/`grep`'s `MAX_RESULTS`) - that keeps the huge string from ever being built,
   * which this cannot; this is what guarantees the entry is bounded regardless.
   *
   * Applied BEFORE both `onEvent` and `appendEntry`, so the run log, the full-context log, the
   * session file and the UI are all bounded too - in the real failures every one of them took the
   * full 11 MB.
   */
  private async boundToolOutput(output: string, toolName: string, options: RunOptions): Promise<string> {
    const maxChars = maxToolOutputChars(options.contextWindow);
    if (output.length <= maxChars) return output;
    const spillPath = await spillToolOutput(options.toolOutputDir, toolName, output);
    return truncateToolOutput(output, maxChars, spillPath).text;
  }

  /**
   * The same bound for a user message, applied where the entry is created so nothing downstream can
   * ever see an unbounded one - see `maxUserInputTokens()` for why a pasted megabyte is now a
   * standing hazard rather than a theoretical one (the first message is pinned for the whole
   * session, and the window shrinks when llama-server is restarted with more slots).
   *
   * Spills to the same directory as oversized tool output, so the full text is always recoverable
   * by `read_file` even though the entry is bounded. A failed spill degrades to a marker without a
   * path, exactly as `boundToolOutput` does: a bounded message with no spill is still correct, and
   * losing the turn over a diagnostic write would be worse.
   *
   * Images are deliberately untouched. They are not counted by `estimateTextTokens` and have their
   * own provider-side limits; bounding them is a separate problem from bounding text.
   */
  private async boundUserInput(message: string, options: RunOptions): Promise<string> {
    const maxChars = maxUserInputChars(options.contextWindow);
    if (message.length <= maxChars) return message;
    const spillPath = await spillToolOutput(options.toolOutputDir, 'user-input', message);
    return truncateUserInput(message, maxChars, spillPath).text;
  }

  /**
   * The id of the one entry compaction may never hide: the **first** `user`/`input` entry, which is
   * the task definition. Everything else in the log is derived from it - the model's reasoning, its
   * tool calls, their results, and the summaries that replace them - so it is the single entry whose
   * loss cannot be compensated for by any summary, however good.
   *
   * Real failure this exists to prevent (2026-10-07, first live tier-3 run): a 180-subsection task
   * compacted twelve times over two hours. `findCutPoint()` legitimately cut past index 0 - a cut is
   * safe before a turn boundary *or* after a completed tool round, and a single long turn has only
   * the latter - so `maybeCompact()`'s `slice(0, cutPoint)` swept the prompt up with everything else
   * and `releaseEntryContent()` destroyed it. The model then had no statement of its task: it began
   * reading o4c's own `FULLCONTEXT.jsonl` files to reconstruct the subsystem matrix, its reasoning
   * grew 3.2x (median 1,710 -> 5,456 chars), it hit the `max_tokens` ceiling fourteen times, and one
   * truncated reply finally arrived with no tool call at all, which ends the turn. On `/resume` the
   * next compaction summarized 252 entries that were by then mostly released placeholders, freed
   * 2,363 tokens, and the pre-send hard stop refused the turn - an unrecoverable session.
   *
   * Only the first one is pinned, deliberately. Later user turns stay compactable (a long
   * conversation's early questions genuinely are summarizable, and an unbounded pin would reintroduce
   * the growth compaction exists to stop) - they are merely never *released* any more, which
   * `releaseEntryContent()` enforces separately. Scans from the start rather than caching an id: the
   * list is small, this runs once per compaction, and a cached id would have to survive `/resume`
   * re-indexing and `/clear`.
   */
  private pinnedEntryId(): string | undefined {
    for (const entry of this.entries) {
      if (entry.type === 'user' && entry.sub_type === 'input') return entry.id;
    }
    return undefined;
  }

  /**
   * §2.3's MicroCompact tier (2026-09-28) - tier 2 of 3, cheaper than `maybeCompact()`'s real
   * summarization call (tier 3) and run before it. No API call at all: old `toolcall`/
   * `toolcallresponse` pairs (matched by `tool_call_id`, not assumed adjacent) get flipped
   * `agent_visible=false` in place, exactly like `maybeCompact()`'s own entries - append-and-flip,
   * never rewrite (codex's constraint, same reasoning as tier 3). One `prune`-typed marker entry
   * is appended per pass, however many pairs it found this round - not one per pair, which would
   * just be noise for what's otherwise a routine, frequent, free operation.
   *
   * Synchronous (no `await`) - there's no provider call to make, which is the entire point of this
   * tier existing. Skips entirely once nothing new is left to prune (either the log is still
   * smaller than `keepRecentTokens`, or every old pair in range was already hidden by an earlier
   * pass) - a marker entry that pruned nothing would be actively misleading.
   */
  private maybeMicroCompact(
    contextWindow: number,
    settings: CompactionSettings,
    onEvent: (event: AgentEvent) => void,
    onEntry: (entry: ContextEntry) => void,
    modeInstruction?: string,
  ): void {
    const microCompactReserve = settings.microCompactReserveTokens ?? DEFAULT_MICRO_COMPACT_RESERVE_TOKENS;
    // Hybrid real+delta estimate (see hybridPromptTokenEstimate's own doc comment) - falls back to
    // the exact same plain estimate this line used to compute directly when there's no real usage
    // yet, so this is a no-op for any scenario without one (every existing test, until now).
    const effectiveVisible = this.hybridPromptTokenEstimate(modeInstruction);
    if (!shouldCompact(effectiveVisible, contextWindow, microCompactReserve)) return;

    // Pass 1, independent of age: a single entry that is already pathologically large. Runs BEFORE
    // the cutoff check below, because that check returns early for exactly the shape this exists to
    // rescue - and because `keepRecentTokens` actively protects the newest entry, which is where an
    // oversized tool result lands. See `pruneOversizedToolResults()`.
    const oversized = this.pruneOversizedToolResults(contextWindow);

    // Pass 2 (plan 0006 B10): file reads a later read or full write made redundant, whatever their
    // age - duplicates go before anything unique does. When that alone brings the context back
    // under the line, the age-based pass below does not run, so older unique content stays.
    const duplicates = this.pruneSupersededReads();
    if (duplicates.pairs > 0 && !shouldCompact(this.hybridPromptTokenEstimate(modeInstruction), contextWindow, microCompactReserve)) {
      this.emitPruneMarker(oversized.pairs + duplicates.pairs, oversized.tokens + duplicates.tokens, oversized.pairs, onEvent, onEntry, duplicates.pairs);
      return;
    }

    const cutoff = microCompactCutoffIndex(this.entries, settings.keepRecentTokens);
    if (cutoff === 0) {
      // Nothing old enough for the age-based pass, but passes 1-2 may still have freed something.
      this.emitPruneMarker(oversized.pairs + duplicates.pairs, oversized.tokens + duplicates.tokens, oversized.pairs, onEvent, onEntry, duplicates.pairs);
      return;
    }

    // Matched by id rather than assumed adjacent (unlike loop.ts's own append order, which is
    // always back-to-back) - correct regardless of what ends up between them, e.g. an earlier
    // compaction/prune marker. Index tracked alongside the entry, not just the entry itself -
    // `microCompactCutoffIndex` doesn't snap to a turn boundary the way `findCutPoint` does, so
    // the cutoff can land exactly between a pair; both entries must be strictly before it, or a
    // response `microCompactCutoffIndex` meant to keep in the verbatim recent tail could get
    // hidden anyway just because its call happened to fall on the old side of the cutoff.
    const responsesByCallId = new Map<string, { entry: ContextEntry; index: number }>();
    this.entries.forEach((entry, index) => {
      if (entry.type === 'ai' && entry.sub_type === 'toolcallresponse' && entry.tool_call_id) {
        responsesByCallId.set(entry.tool_call_id, { entry, index });
      }
    });

    let prunedPairCount = oversized.pairs + duplicates.pairs;
    let tokensFreed = oversized.tokens + duplicates.tokens;
    for (let i = 0; i < cutoff; i++) {
      const call = this.entries[i];
      if (call.type !== 'ai' || call.sub_type !== 'toolcall' || call.agent_visible === false || !call.tool_call_id) {
        continue;
      }
      const found = responsesByCallId.get(call.tool_call_id);
      if (!found || found.index >= cutoff || found.entry.agent_visible === false) continue;
      const response = found.entry;

      tokensFreed += estimateTokens(call) + estimateTokens(response);
      this.deindexEntry(call);
      call.agent_visible = false;
      this.indexEntry(call);
      this.deindexEntry(response);
      response.agent_visible = false;
      this.indexEntry(response);
      this.releaseEntryContent(call);
      this.releaseEntryContent(response);
      prunedPairCount += 1;
    }
    this.emitPruneMarker(prunedPairCount, tokensFreed, oversized.pairs, onEvent, onEntry, duplicates.pairs);
  }

  /**
   * Hides superseded file reads - see `supersededReadIds()` - call and response together, with the
   * same append-and-flip discipline as the other passes.
   */
  private pruneSupersededReads(): { pairs: number; tokens: number } {
    const ids = new Set(supersededReadIds(this.entries));
    if (ids.size === 0) return { pairs: 0, tokens: 0 };
    let tokens = 0;
    for (const entry of this.entries) {
      if (!entry.tool_call_id || !ids.has(entry.tool_call_id) || entry.agent_visible === false) continue;
      if (entry.sub_type !== 'toolcall' && entry.sub_type !== 'toolcallresponse') continue;
      tokens += estimateTokens(entry);
      this.deindexEntry(entry);
      entry.agent_visible = false;
      this.indexEntry(entry);
      // Not released, unlike the other passes: the entry stays whole in history (and the session
      // file); only the request stops carrying a copy the model has a newer version of.
    }
    return { pairs: ids.size, tokens };
  }

  /**
   * Hides any still-visible `toolcallresponse` whose own estimate is more than
   * `OVERSIZED_TOOL_RESULT_MULTIPLE` times what one result is allowed (see `tools/toolOutput.ts`),
   * no matter how recent it is - the one case the age-based pass structurally cannot reach, because
   * `keepRecentTokens` is a floor that protects the newest entries and an oversized result is
   * usually the newest entry there is. The real logs show the consequence: MicroCompact freeing 29
   * tokens while a 3.4M-token entry sat untouched in the protected tail.
   *
   * With `boundToolOutput()` in place nothing can produce such an entry any more, so this is purely
   * a recovery path for history that predates it - a session saved before the cap shipped and
   * reloaded by `/resume` is otherwise permanently unusable, since the pre-turn hard stop fires
   * before the turn can do anything about it.
   *
   * The paired `toolcall` is hidden along with the response, never the response alone: an assistant
   * message whose tool call has no answer is a malformed request (the context-window suite's own
   * `call-has-result` invariant), so a half-hidden pair would trade one failure for another. Same
   * append-and-flip discipline as the rest of §2.3 - visibility flips and the heavy payload is
   * released, nothing is rewritten or deleted.
   */
  private pruneOversizedToolResults(contextWindow: number): { pairs: number; tokens: number } {
    const threshold = maxToolOutputTokens(contextWindow) * OVERSIZED_TOOL_RESULT_MULTIPLE;
    let pairs = 0;
    let tokens = 0;

    const callsById = new Map<string, ContextEntry>();
    for (const entry of this.entries) {
      if (entry.type === 'ai' && entry.sub_type === 'toolcall' && entry.tool_call_id) {
        callsById.set(entry.tool_call_id, entry);
      }
    }

    for (const response of this.entries) {
      if (response.type !== 'ai' || response.sub_type !== 'toolcallresponse') continue;
      if (response.agent_visible === false) continue;
      if (estimateTokens(response) <= threshold) continue;

      tokens += estimateTokens(response);
      this.deindexEntry(response);
      response.agent_visible = false;
      this.indexEntry(response);
      this.releaseEntryContent(response);

      const call = response.tool_call_id ? callsById.get(response.tool_call_id) : undefined;
      if (call && call.agent_visible !== false) {
        tokens += estimateTokens(call);
        this.deindexEntry(call);
        call.agent_visible = false;
        this.indexEntry(call);
        this.releaseEntryContent(call);
      }
      pairs += 1;
    }
    return { pairs, tokens };
  }

  /**
   * One marker per pass, however many pairs it hid - a `prune` entry per pair would just be noise
   * for a routine, free operation. Appended at the end, not spliced: unlike a full compaction's
   * single contiguous block, the pairs this hid are scattered among still-visible entries (user
   * turns, responses, an earlier summary), so there is no one position that reads as "where they
   * used to be," and the end is where this pass happened chronologically anyway.
   *
   * `oversizedPairs` only affects the wording. Calling an oversized result that arrived this very
   * round an "older tool call" would be actively misleading about what was dropped.
   */
  private emitPruneMarker(
    prunedPairCount: number,
    tokensFreed: number,
    oversizedPairs: number,
    onEvent: (event: AgentEvent) => void,
    onEntry: (entry: ContextEntry) => void,
    supersededPairs = 0,
  ): void {
    if (prunedPairCount === 0) return;

    const plural = prunedPairCount === 1 ? '' : 's';
    let what: string;
    if (supersededPairs === prunedPairCount) {
      what = `superseded file read${plural} (a newer copy is still in context)`;
    } else if (oversizedPairs === 0 && supersededPairs === 0) {
      what = `older tool call${plural}`;
    } else if (oversizedPairs === prunedPairCount) {
      what = `oversized tool result${plural}`;
    } else {
      const parts = [oversizedPairs ? `${oversizedPairs} oversized` : '', supersededPairs ? `${supersededPairs} superseded file reads` : ''].filter(Boolean);
      what = `tool calls, ${parts.join(' and ')} among them`;
    }

    const pruneEntry = aiPruneEntry(prunedPairCount, tokensFreed, what);
    this.entries.push(pruneEntry);
    this.indexEntry(pruneEntry);
    onEntry(pruneEntry);
    onEvent({ type: 'prune', text: `Pruned ${prunedPairCount} ${what} (~${tokensFreed} tokens freed).` });
  }

  /**
   * §2.3's real compaction pass - checked once at the top of `run()`, before the new turn's own
   * user message is appended. Best-effort: any failure (provider error, abort) is caught and
   * swallowed here rather than failing the turn itself - a skipped compaction just means this
   * turn's request may come in over budget and fail on its own, exactly the pre-existing behavior
   * before compaction existed, not a new regression. Nothing is mutated unless the summarization
   * call actually succeeds, so a failure never leaves history in a half-compacted state.
   */
  /** K3: `compactIfNeeded`, traced as a span only when it actually compacted. */
  private async maybeCompact(...args: Parameters<AgentLoop['compactIfNeeded']>): Promise<void> {
    if (!this.turnSpan) return this.compactIfNeeded(...args);
    const count = () => this.entries.reduce((n, e) => n + (e.sub_type === 'compaction' ? 1 : 0), 0);
    const before = count();
    const span = this.span('compaction', args[8] ? 'manual' : 'auto');
    try {
      await this.compactIfNeeded(...args);
    } finally {
      if (count() === before) span.discard();
      else span.end();
    }
  }

  private async compactIfNeeded(
    contextWindow: number,
    settings: CompactionSettings,
    onEvent: (event: AgentEvent) => void,
    onEntry: (entry: ContextEntry) => void,
    onProviderCall: (call: { request: CompletionRequest; response: CompletionResponse }) => void,
    signal?: AbortSignal,
    modeInstruction?: string,
    thinkLevel?: ThinkLevel,
    /** `/compact` (D6): run whatever the size, and keep this in detail. */
    manual?: { focus?: string },
  ): Promise<void> {
    // Hybrid real+delta estimate - see hybridPromptTokenEstimate's own doc comment and
    // maybeMicroCompact's identical swap above.
    let effectiveVisible = this.hybridPromptTokenEstimate(modeInstruction);
    // Near the line, ask the server for the exact size of the request about to go out (plan 0006
    // A14): an estimate a few percent off decides compaction early, or too late for the reply to
    // fit. Only near the line - far from it the estimate decides the same way and costs nothing.
    if (this.provider.countTokens && this.wireDefs && Math.abs(effectiveVisible - (contextWindow - settings.reserveTokens)) <= contextWindow * 0.1) {
      const exact = await this.provider.countTokens({
        systemPrompt: this.systemPrompt,
        messages: toWireMessages(this.requestProjection?.entries ?? this.entries),
        tools: this.wireDefs,
        thinkLevel,
      });
      if (exact !== undefined) effectiveVisible = exact;
    }
    // Cheapest first (D7): superseded file reads go before anything is summarized; when that alone
    // brings the request under the line, there is nothing to summarize.
    if (!manual && shouldCompact(effectiveVisible, contextWindow, settings.reserveTokens)) {
      const duplicates = this.pruneSupersededReads();
      if (duplicates.pairs > 0) {
        this.emitPruneMarker(duplicates.pairs, duplicates.tokens, 0, onEvent, onEntry, duplicates.pairs);
        effectiveVisible = this.hybridPromptTokenEstimate(modeInstruction);
      }
    }
    if (!manual && !shouldCompact(effectiveVisible, contextWindow, settings.reserveTokens)) return;
    // A manual /compact (D6) folds nearly everything: only about the last turn stays verbatim.
    const cutPoint = findCutPoint(this.entries, manual ? Math.min(settings.keepRecentTokens, 1000) : settings.keepRecentTokens);
    if (cutPoint === 0) return; // no safe turn boundary to cut at yet - skip this round
    try {
      this.onBeforeCompact?.(manual ? 'manual' : 'auto');
    } catch {
      // An observer cannot stop a compaction.
    }

    const toCompact = this.entries.slice(0, cutPoint);
    // An earlier compaction's own summary entry, if this round's cut point has pushed it into the
    // region being folded away again - its stored summary seeds an update instead of a fresh
    // regenerate-from-scratch call (§2.3's iterative-summary requirement).
    let previousSummary: unknown;
    for (let i = toCompact.length - 1; i >= 0; i--) {
      const entry = toCompact[i];
      if (entry.type === 'ai' && entry.sub_type === 'compaction') {
        try {
          previousSummary = (JSON.parse(entry.content) as { summary?: unknown }).summary;
        } catch {
          // Malformed stored content - proceed without a seed rather than failing compaction.
        }
        break;
      }
    }

    let summary: unknown;
    const tokensBefore = this.visibleTokenEstimate;
    // 70% of the reserve held for this call's own prompt, in chars (this codebase's own
    // chars/4 ~= tokens convention) - leaves headroom in the same reserve for the system prompt
    // above and the JSON response itself, rather than letting `toCompact` (which has no upper
    // bound of its own - see buildCompactionPrompt's own doc comment on the probed gap this
    // closes) consume the entire budget or more.
    const maxContentChars = Math.max(4000, Math.floor(settings.reserveTokens * 0.7) * 4);
    // First choice (plan 0006 A11): the conversation exactly as last sent plus one instruction, so
    // the server reuses its cache instead of processing a fresh copy of the history - and the main
    // conversation is still in the slot afterwards. Only when there is room for the reply.
    const sharedRoom = contextWindow - effectiveVisible - 512;
    if (sharedRoom >= 2048 && this.wireDefs) {
      const keepEntry = this.entries[cutPoint];
      const sharedRequest: CompletionRequest = {
        systemPrompt: this.systemPrompt,
        messages: [
          ...toWireMessages(this.requestProjection?.entries ?? this.entries),
          { role: 'user', content: buildSharedCompactionInstruction({ keepFrom: keepEntry?.content, hasPreviousSummary: previousSummary !== undefined, focus: manual?.focus }) },
        ],
        tools: this.wireDefs,
        toolChoice: 'none',
        responseSchema: SUMMARY_SCHEMA,
        maxTokens: Math.min(8192, sharedRoom),
        thinkLevel: 'nothink',
        signal,
      };
      try {
        const response = await this.provider.complete(sharedRequest);
        onProviderCall({ request: sharedRequest, response });
        const parsed = parseSummary(response.content);
        // parseSummary wraps unparseable text as { current_work }; only real JSON is taken here,
        // anything else falls through to the standalone request below.
        if (parsed && typeof parsed === 'object' && !(Object.keys(parsed).length === 1 && 'current_work' in parsed)) summary = parsed;
      } catch {
        // Fall through to the standalone request.
      }
    }
    if (summary === undefined) {
      const request: CompletionRequest = {
        systemPrompt:
          'You produce structured JSON summaries of coding-agent conversation history for context compaction. Output only the JSON object, nothing else.',
        messages: [
          { role: 'user', content: buildCompactionPrompt({ entries: toCompact, previousSummary, maxContentChars, focus: manual?.focus }) },
        ],
        tools: [],
        responseSchema: SUMMARY_SCHEMA,
        purpose: 'side',
        signal,
      };
      try {
        const response = await this.provider.complete(request);
        onProviderCall({ request, response });
        summary = parseSummary(response.content);
      } catch {
        return; // best-effort - see this method's own doc comment
      }
    }

    // Real flaw found via direct hands-on observation (not just probing): compacting a small
    // region can produce a net *increase* - a structured JSON summary (user_intent/
    // technical_concepts/files/errors_and_fixes/problem_solving/pending_tasks/current_work/
    // next_step) has its own baseline size, and when it replaces only a handful of small entries,
    // the summary can cost more than what it removed. Measured before mutating anything (never
    // partially applies a compaction only to discover afterward it should be undone) - if the
    // summary wouldn't actually shrink the visible history, this round is declined the same
    // best-effort way a failed provider call already is above: no mutation, no entry, no event.
    // shouldCompact() will simply be asked again next check, once more real history has
    // accumulated and there's an actual net win to make.
    const firstKeptEntryId = this.entries[cutPoint]?.id;
    const summaryEntry = aiCompactionEntry(summary, firstKeptEntryId, tokensBefore, fileActivity(toCompact));
    // The pinned entry is excluded from the net-benefit arithmetic as well as from the hiding loop
    // below - counting tokens this round is not going to remove would overstate the win and could
    // wave through a compaction that actually grows the visible history, which is the exact flaw
    // this guard exists to catch.
    const pinnedId = this.pinnedEntryId();
    const tokensRemoved = toCompact.reduce(
      (sum, e) => sum + (e.agent_visible !== false && e.id !== pinnedId ? estimateTokens(e) : 0),
      0,
    );
    if (estimateTokens(summaryEntry) >= tokensRemoved) return;

    // Flip visibility via deindex/mutate/reindex so visibleTokenEstimate's bookkeeping (owned by
    // those two methods) stays correct - never touch agent_visible directly without going through
    // them. Entries an earlier compaction already hid are skipped, not double-counted; the pinned
    // task definition (`pinnedEntryId()`) is skipped permanently.
    for (const entry of toCompact) {
      if (entry.id === pinnedId) continue;
      if (entry.agent_visible === false) continue;
      this.deindexEntry(entry);
      entry.agent_visible = false;
      this.indexEntry(entry);
      this.releaseEntryContent(entry);
    }

    // Spliced in at the cut point itself (not appended to the end) so it sits exactly where the
    // hidden entries used to be in reading order - toWireMessages() then naturally emits it as
    // the first thing the model sees, immediately before the untouched, still-verbatim tail.
    this.entries.splice(cutPoint, 0, summaryEntry);
    this.indexEntry(summaryEntry);
    onEntry(summaryEntry);
    onEvent({
      type: 'compaction',
      text: `Compacted ${toCompact.length} older entries (~${tokensBefore} -> ~${this.visibleTokenEstimate} tokens estimated).`,
    });
  }

  /**
   * A side question about the conversation (plan 0006 C8, `/btw`): one request built exactly like
   * the next turn's - same system prompt, tools and messages, so the server reuses its cached
   * prefix - plus the question, with tools off. Neither the question nor the answer is added to
   * history, so the conversation goes on as if it had not been asked. Usage is counted.
   */
  async askAside(question: string, options: { signal?: AbortSignal; thinkLevel?: ThinkLevel; contextWindow?: number; onToken?: (delta: string, kind: 'think' | 'text') => void } = {}): Promise<string> {
    await this.refreshRequestProjection({ contextWindow: options.contextWindow }, () => {});
    const entries = this.requestProjection?.entries ?? this.entries;
    const last = this.lastMainRequest;
    const response = await this.provider.complete({
      systemPrompt: last?.systemPrompt ?? this.systemPrompt,
      messages: [...toWireMessages(entries), { role: 'user', content: question }],
      tools: last?.tools ?? [],
      toolChoice: 'none',
      maxTokens: 4096,
      thinkLevel: options.thinkLevel ?? 'low',
      signal: options.signal,
      onToken: options.onToken,
    });
    addUsage(this.usage, response.usage);
    return splitThinkBlock(response.content).response.trim();
  }

  /**
   * One standalone request outside the conversation - for features like /reflect (D4) that ask the
   * model something with their own prompt. Tools off, the side slot, no thinking; usage counted.
   */
  async sideRequest(prompt: string, options: { responseSchema?: Record<string, unknown>; maxTokens?: number; signal?: AbortSignal } = {}): Promise<string> {
    const response = await this.provider.complete({
      systemPrompt: 'You are a careful assistant. Answer exactly in the format asked for.',
      messages: [{ role: 'user', content: prompt }],
      tools: [],
      thinkLevel: 'nothink',
      purpose: 'side',
      maxTokens: options.maxTokens ?? 1024,
      ...(options.responseSchema ? { responseSchema: options.responseSchema } : {}),
      signal: options.signal,
    });
    addUsage(this.usage, response.usage);
    return splitThinkBlock(response.content).response.trim();
  }

  /**
   * The request as it stands, for /context's breakdown (D5): the last one sent, or - in a fresh
   * process that has not sent one yet - one built from history and the current tools.
   */
  previewRequest(): { systemPrompt: string; messages: Message[]; tools: ToolDefinition[] } {
    if (this.lastMainRequest) {
      return { systemPrompt: this.lastMainRequest.systemPrompt ?? this.systemPrompt, messages: this.lastMainRequest.messages, tools: this.lastMainRequest.tools };
    }
    const entries = this.requestProjection?.entries ?? this.entries;
    return {
      systemPrompt: this.systemPrompt,
      messages: toWireMessages(entries),
      tools: this.wireDefs ?? this.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    };
  }

  /**
   * `/compact [focus]` (plan 0006 D6): summarize the older part of the conversation now, with the
   * focus text telling the summary what to keep in detail. Returns the estimated size before and
   * after, or undefined when there was nothing old enough to fold (no turn boundary to cut at).
   */
  async compactNow(options: { contextWindow: number; focus?: string; signal?: AbortSignal; onEvent?: (event: AgentEvent) => void; onEntry?: (entry: ContextEntry) => void }): Promise<{ before: number; after: number } | undefined> {
    const before = this.visibleTokenEstimate;
    const compactions = this.entries.filter((e) => e.sub_type === 'compaction').length;
    await this.refreshRequestProjection({ contextWindow: options.contextWindow }, () => {});
    await this.maybeCompact(
      options.contextWindow,
      compactionSettingsForWindow(options.contextWindow),
      options.onEvent ?? (() => {}),
      options.onEntry ?? (() => {}),
      () => {},
      options.signal,
      undefined,
      undefined,
      { focus: options.focus },
    );
    if (this.entries.filter((e) => e.sub_type === 'compaction').length === compactions) return undefined;
    return { before, after: this.visibleTokenEstimate };
  }

  /**
   * /doctor's tool-call round trip (E3): one tiny request with one tool, asking the model to call
   * it. A model or chat template that cannot make structured tool calls fails here, plainly.
   */
  async probeToolCall(signal?: AbortSignal): Promise<{ ok: boolean; detail: string }> {
    const started = Date.now();
    const response = await this.provider.complete({
      messages: [{ role: 'user', content: 'Call the ping tool with n = 1. Do nothing else.' }],
      tools: [{ name: 'ping', description: 'A health check. Call it when asked to.', inputSchema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] } }],
      maxTokens: 400,
      thinkLevel: 'nothink',
      purpose: 'side',
      signal,
    });
    addUsage(this.usage, response.usage);
    const call = response.toolCalls[0];
    const ms = Date.now() - started;
    if (call?.name === 'ping') return { ok: true, detail: `ping called with ${JSON.stringify(call.input)} in ${(ms / 1000).toFixed(1)} s` };
    return { ok: false, detail: `no structured tool call came back (reply: ${JSON.stringify(response.content.slice(0, 120))})` };
  }

  /** K3: trace every turn from now on into `tracer` (spans written when each turn ends). */
  setTracer(tracer: TurnTracer | undefined): void {
    this.tracer = tracer;
  }

  /** A span under the open turn, or the shared no-op when nothing is being traced. */
  private span(kind: SpanKind, name: string): SpanHandle {
    return this.tracer && this.turnSpan ? this.tracer.start(kind, name, this.turnSpan) : NO_SPAN;
  }

  async run(userMessage: string, options: RunOptions = {}): Promise<string> {
    if (this.runDepth === 0) {
      this.turnPhases = undefined;
      this.requestPhases = undefined;
    }
    this.runDepth += 1;
    try {
      return await this.runTraced(userMessage, options);
    } finally {
      this.runDepth -= 1;
    }
  }

  private async runTraced(userMessage: string, options: RunOptions): Promise<string> {
    const tracer = this.tracer;
    // A nested run (a sub-agent on this loop) is traced inside the outer turn, not as its own.
    if (!tracer || this.turnSpan) return this.runTurn(userMessage, options);
    const firstLine = userMessage.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
    const turn = tracer.start('turn', firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine);
    this.turnSpan = turn;
    let error: string | undefined;
    try {
      return await this.runTurn(userMessage, options);
    } catch (err) {
      error = err instanceof Error ? err.name : 'error';
      throw err;
    } finally {
      this.turnSpan = undefined;
      turn.end(error ? { error } : {});
      try {
        tracer.flush();
      } catch {
        // A trace that cannot be written costs the trace, never the turn.
      }
    }
  }

  private async runTurn(userMessage: string, options: RunOptions = {}): Promise<string> {
    const configuredMaxIterations = options.maxIterations ?? 25;
    const maxIterations = configuredMaxIterations > 0 ? configuredMaxIterations : Infinity;
    const onEvent = options.onEvent ?? (() => {});
    const callerOnEntry = options.onEntry ?? (() => {});
    const onProviderCall = options.onProviderCall ?? (() => {});
    /** Reports a core component degrading, on the channel App.tsx keeps a permanent record of. */
    const warnSeam = (text: string) => onEvent({ type: 'warning', text });
    /** What a core component added that the user should see it added - `RequestBuild.info`. */
    const infoSeam = (text: string) => onEvent({ type: 'info', text });
    // The caller's own `onEntry` runs FIRST and unguarded - it is session persistence, and a
    // failure there should surface rather than be swallowed behind a component's. Core components
    // then observe, each one caught (see `CoreRegistry.notifyEntry`). Left as the bare callback
    // when nothing is registered, so a session without core components is byte-for-byte the old
    // path.
    const onEntry = this.core.hasEntryObservers()
      ? (entry: ContextEntry) => {
          callerOnEntry(entry);
          this.core.notifyEntry(entry, warnSeam);
        }
      : callerOnEntry;

    // Before anything else, including the compaction check: tools discovered asynchronously
    // (MCP servers) have to be in `this.tools` before `toolDefs` is built below, or this turn
    // would advertise a tool list the session is about to stop having. See
    // `registerPendingTools`. Cleared first so a turn that throws does not re-wait on the next.
    if (this.pendingTools) {
      const pending = this.pendingTools;
      this.pendingTools = undefined;
      for (const notice of await pending) onEvent({ type: 'warning', text: notice });
    }

    // Checked before this turn's own user message is appended, so the check reflects exactly
    // what's already in history from prior turns - a completed compaction here is committed
    // regardless of whether this turn itself later aborts (it isn't part of what `rollbackTo`
    // below undoes; it already happened as its own, prior, successful step). Tier 2 (free) always
    // runs before tier 3 (one real API call) - §2.3's cheap-first ordering.
    // Real bug found via direct reproduction (2026-10-02): even with the cutoffChain fix below,
    // a resumed session whose saved history was ALREADY over the server's hard limit (the
    // "/resume dies out" case - two failed live runs, both rejected with the same
    // exceed_context_size_error the first live turn hit) had no way to fail gracefully - it just
    // repeated the same raw server 400 every time. Verified directly against real Claude Code's
    // own hard-stop (`src/query.ts`'s blocking-limit check, `calculateTokenWarningState` in
    // `services/compact/autoCompact.ts`) via source read, not guessed: same idea here - after
    // compaction has had its chance, if the next request would still be too close to the hard
    // limit, refuse to send it and say so clearly instead of letting the server reject it.
    // Started at 3000 (matching real Claude Code's own MANUAL_COMPACT_BUFFER_TOKENS exactly,
    // confirmed in source) but that wasn't enough in practice: confirmed live AGAIN (2026-10-03,
    // same 4-session stress test, request 57345 > 57344 n_ctx) - the hybrid estimate's real-usage
    // anchor was confirmed fresh every round (verified directly: a standalone curl against the
    // live server shows llama-server DOES send `usage` on a max_tokens cutoff, no staleness bug),
    // so the miss came from the ESTIMATED DELTA itself - one round's dense code (a hand-written
    // tokenizer/interpreter, lots of brackets/punctuation) likely tokenizes denser than chars/4
    // assumes, the same density problem real Claude Code's own reference handles for JSON
    // specifically (contextwindow.md's bytesPerTokenForFileType) but we don't yet handle for code.
    // Without real calibration data to fix the estimate itself, widened the safety margin instead
    // - cheap (a bit of earlier compaction) against a demonstrated multi-thousand-token miss in a
    // single round. 8000 cap / 15% comfortably covers the ~3000-token miss actually observed, with
    // real headroom left over; still scaled down for a tiny unit-test window so it can't swallow
    // the whole window on its own.
    const hardStopReserveTokens = (contextWindow: number): number => Math.min(8000, Math.floor(contextWindow * 0.15));
    const hardStopMessage = (): string | null => {
      if (!options.contextWindow) return null;
      const estimate = this.hybridPromptTokenEstimate(options.modeInstruction);
      if (estimate < options.contextWindow - hardStopReserveTokens(options.contextWindow)) return null;
      return `Context window is nearly full (~${estimate.toLocaleString()} / ${options.contextWindow.toLocaleString()} tokens) and compaction couldn't free enough room to continue safely. Try /clear, or a narrower request.`;
    };

    // Per direct instruction (2026-10-03): check before every send - if usage is at/above 80% of
    // the window, pause (don't send yet) and compact, targeting 25% headroom (i.e. back down to
    // ~75%), THEN send. This runs AFTER the normal every-round compaction calls below (which use
    // whatever reserveTokens/microCompactReserveTokens this run was actually configured with) -
    // this is a separate, simple percentage-based escalation for when that wasn't enough: forces
    // both tiers to retry against a 25%-of-window reserve regardless of their own configured
    // numbers, bounded to a few attempts (same bounded-retry shape hermes-agent and real Claude
    // Code's own blocking-limit skip-conditions use - source-verified, not guessed) so a model that
    // keeps regenerating content compaction can't shrink still stops retrying eventually rather
    // than looping forever. Falls through to hardStopMessage() above as the final backstop if even
    // this can't get below 80%.
    const COMPACT_PAUSE_RATIO = CONTEXT_PRESSURE_RATIO;
    const COMPACT_TARGET_RATIO = 0.75;
    const MAX_FORCED_COMPACT_ATTEMPTS = 3;
    const pauseAndCompactIfOverEighty = async (beforeNewMessage = false): Promise<void> => {
      if (!options.contextWindow) return;
      const contextWindow = options.contextWindow;
      for (let attempt = 0; attempt < MAX_FORCED_COMPACT_ATTEMPTS; attempt++) {
        const before = this.hybridPromptTokenEstimate(options.modeInstruction);
        if (before < contextWindow * COMPACT_PAUSE_RATIO) return; // under 80% - nothing to do
        // Front-end checklist #13: say so. This gate has paused and force-compacted silently since
        // 2026-10-03, which left a compaction looking like routine housekeeping rather than the
        // session telling you it is near the edge - the plan called an active warning "the actual
        // preventive fix for the silent-hang incident". Only on the first attempt: the retries are
        // one escalation, not three separate events.
        //
        // Naturally edge-triggered, with no state to keep: the gate only runs when usage is over
        // the line, and a successful pass leaves it at ~75%, so the next turn is silent unless it
        // climbs back over. A session that cannot be compacted below the line warns each turn,
        // which is correct - it really is pausing and compacting each turn, and the nearly-full
        // backstop below is about to speak up too.
        if (attempt === 0) {
          onEvent({
            type: 'warning',
            text:
              `Context at ${Math.round((before / contextWindow) * 100)}% ` +
              `(~${before.toLocaleString()} / ${contextWindow.toLocaleString()} tokens) - ` +
              'compacting to make room before this send.',
          });
        }
        const forcedReserve = Math.floor(contextWindow * (1 - COMPACT_TARGET_RATIO));
        const forcedSettings: CompactionSettings = {
          ...(options.compactionSettings ?? compactionSettingsForWindow(contextWindow)),
          reserveTokens: forcedReserve,
          microCompactReserveTokens: forcedReserve,
        };
        this.maybeMicroCompact(contextWindow, forcedSettings, onEvent, onEntry, options.modeInstruction);
        await this.maybeCompact(
          contextWindow,
          forcedSettings,
          onEvent,
          onEntry,
          onProviderCall,
          options.signal,
          options.modeInstruction,
          options.thinkLevel,
        );
        // The compaction above changed the entry set, so the cached projection is stale by
        // construction; without this the progress check below would compare the new estimate
        // against a projection taken before the compaction.
        await this.refreshRequestProjection(options, warnSeam, beforeNewMessage, infoSeam);
        const after = this.hybridPromptTokenEstimate(options.modeInstruction);
        if (after >= before) return; // no progress this round - stop retrying, let hardStopMessage decide
      }
    };

    if (options.contextWindow) {
      const compactionSettings = options.compactionSettings ?? compactionSettingsForWindow(options.contextWindow);
      // Before anything reads an estimate: the triggers below measure what the seam will actually
      // send, and with a request hook registered that is not the same as the visible history.
      // `true`: the new message is not in history yet - see `RequestBuild.beforeNewMessage`.
      await this.refreshRequestProjection(options, warnSeam, true, infoSeam);
      this.maybeMicroCompact(options.contextWindow, compactionSettings, onEvent, onEntry, options.modeInstruction);
      await this.maybeCompact(
        options.contextWindow,
        compactionSettings,
        onEvent,
        onEntry,
        onProviderCall,
        options.signal,
        options.modeInstruction,
        options.thinkLevel,
      );
      await pauseAndCompactIfOverEighty(true);
      const preTurnHardStop = hardStopMessage();
      if (preTurnHardStop) {
        onEvent({ type: 'warning', text: preTurnHardStop });
        return '';
      }
    }

    // Saved so an abort mid-turn can roll history back to exactly this point - see the catch
    // block below.
    const lengthBeforeTurn = this.entries.length;
    this.appendEntry(userInputEntry(await this.boundUserInput(userMessage, options), options.images), onEntry);
    // The mode instruction rides in history, once per change, not in the system prompt (plan 0006
    // A5): a mode switch used to rewrite byte zero of every request and cost a full re-process.
    if (options.modeInstruction && options.modeInstruction !== this.lastNote(MODE_NOTE_TAG)) {
      this.appendEntry(noteEntry(options.modeInstruction, [MODE_NOTE_TAG]), onEntry);
    }
    // Components' turn notes (the active plan, the pointer hint), the same way: once, when changed
    // (A8, A10b).
    const turnMessage = this.entries[lengthBeforeTurn]?.content ?? userMessage;
    for (const { name, text } of this.core.turnNotes({ message: turnMessage, info: infoSeam }, (message) => onEvent({ type: 'warning', text: message }))) {
      const tag = `note:${name}`;
      if (text !== this.lastNote(tag)) this.appendEntry(noteEntry(text, [tag]), onEntry);
    }
    const toolDefs = this.syncWireTools(onEvent, onEntry);
    // Identical on every request of the session - see `noteEntry` for why.
    const systemPromptForRequest = this.systemPrompt;

    // Real bug found via hands-on testing, 2026-09-26: abort was previously detected only
    // *reactively*, when the provider call itself happened to reject because of the signal - so
    // a mid-turn Escape (e.g. on a tool confirmation dialog, which isn't wired to the signal at
    // all) didn't actually stop anything; the loop just carried on to the next tool call or the
    // next provider round regardless, showing "every other next window" of confirmations. Checked
    // proactively instead, before each provider round and before each tool call, so an abort
    // requested at any point takes effect at the very next opportunity rather than only if the
    // network layer happens to notice it.
    const checkAborted = (): void => {
      if (options.signal?.aborted) {
        this.rollbackTo(lengthBeforeTurn);
        throw new AbortedError(userMessage);
      }
    };

    // Real bug found via direct reproduction (2026-10-02): a max_tokens-cutoff think block (often
    // tens of thousands of tokens) has no tool_call_id, so MicroCompact never touches it, and
    // there's no new user message anywhere in this unbroken turn for a real compaction to cut at
    // (see findCutPoint()'s own doc comment) - neither existing compaction tier can reach it.
    // Confirmed live twice: once as an unbroken chain of cutoffs (context hit 138% of n_ctx,
    // request rejected outright), and again when the round AFTER a cutoff made a tool call
    // instead (the original cutoff entry just sat there as permanent dead weight - 63622 tokens
    // against a 57344-token server). Tracks the current cutoff round's think/response entries so
    // the moment we move past them - whether the next round is another cutoff OR a tool call -
    // they get hidden via hidePendingCutoffChain() below. Only the newest round's content is what
    // the model actually needs to continue from.
    const cutoffChain: ContextEntry[] = [];
    /**
     * The cut-off assistant entries the next request must END on, passed to `toWireMessages` so the
     * server resumes the sentence. Kept as a positional guarantee at the wire level rather than by
     * ordering the appends, because the end-of-round compaction pass runs after a cutoff like any
     * other round and appends notices of its own - a prune goes out as a user message, a compaction
     * summary joins the assistant group. Empty whenever the next request is not a continuation.
     */
    let continuationEntries: ContextEntry[] = [];
    let emptyTurnRetries = 0;
    // Streams stopped for repeating themselves this turn (B17): two get a nudge, then the turn ends.
    let repetitionStops = 0;
    // Files changed since the last command ran, and whether this turn already asked to verify (B19).
    let changedSinceRun = false;
    let verifyNudged = false;
    // Circles within this turn: the same call and result over and over, A-B-A-B (plan 0006 B16).
    const loopGuard = new LoopGuard();
    let hadToolWork = false;
    /** Consecutive max_tokens cutoffs continued so far this turn, and the text of the last one. */
    let cutoffContinuations = 0;
    let lastCutoffText = '';
    // No continuation prompt after a cutoff: the request simply ends on the cut-off assistant
    // message and the server picks the sentence up where it stopped. A transient user turn used to
    // be appended here (CUTOFF_CONTINUE_PROMPT, 2026-10-07) on the belief that a trailing assistant
    // message makes the model restate the cut-off text rather than continue it. Measured live
    // 2026-10-11 and that belief was wrong - what had been observed was llama-server echoing the
    // prefill back into `content` (the reply is prefix + continuation), which reads as a restatement
    // but is a real continuation. Proof: a prefix ending in the nonsense word "zorblaxian" came back
    // preserved and extended 4/4 runs, with no think block opened. The prompt was also measurably
    // worse - 376-933 output tokens against 56-110, a 1482-3583 char think block against none, and
    // with an unusual prefix (exactly what a mid-word cutoff produces) it spent the entire budget
    // reasoning and returned empty content 4/4. See docs/plans/0003, "Trailing assistant: settled
    // live". Do not re-add it without re-running that probe.
    /**
     * `currentRound` - the entries of the round being processed right now, already appended. The
     * prune marker is placed BEFORE them rather than at the end, because `toWireMessages` sends it
     * as a user-role note (deliberately - see contextEntry.ts, bug 8: as an assistant message the
     * model read its own turn as finished and emitted EOS after one token). Appended last, that
     * user note would sit after a cut-off assistant message and the request would no longer end on
     * the text the server is supposed to continue, which is what makes a chained cutoff restart
     * instead of continuing. Placing it first is also the truer order: the notice describes older
     * material being dropped, not anything in the current round.
     */
    const hidePendingCutoffChain = (currentRound: readonly ContextEntry[] = []): void => {
      if (cutoffChain.length === 0) return;
      let tokensFreed = 0;
      for (const entry of cutoffChain) {
        tokensFreed += estimateTokens(entry);
        this.deindexEntry(entry);
        entry.agent_visible = false;
        this.indexEntry(entry);
        this.releaseEntryContent(entry);
      }
      const pruneEntry = aiPruneEntry(
        cutoffChain.length,
        tokensFreed,
        `superseded max_tokens-cutoff entr${cutoffChain.length === 1 ? 'y' : 'ies'}`,
      );
      const roundStart = currentRound.length > 0 ? this.entries.indexOf(currentRound[0]) : -1;
      if (roundStart >= 0) this.entries.splice(roundStart, 0, pruneEntry);
      else this.entries.push(pruneEntry);
      this.indexEntry(pruneEntry);
      onEntry(pruneEntry);
      onEvent({
        type: 'prune',
        text: `Pruned ${cutoffChain.length} superseded max_tokens-cutoff entr${cutoffChain.length === 1 ? 'y' : 'ies'} from an earlier retry round (~${tokensFreed} tokens freed).`,
      });
      cutoffChain.length = 0;
    };

    // Raised by `continue` at the step limit (B18); `summarizing` = the one tools-off request.
    let stepLimit = maxIterations;
    let summarizing = false;
    for (let i = 0; ; i++) {
      if (i >= stepLimit && !summarizing) {
        const choice = options.onStepLimit ? await options.onStepLimit(i) : 'stop';
        if (choice === 'continue') {
          stepLimit += maxIterations;
        } else if (choice === 'summarize') {
          summarizing = true;
          onEvent({ type: 'warning', text: `Step limit reached (${i} steps) - asking the model to summarize where it got to.` });
          this.appendEntry(
            {
              ...userInputEntry(
                `[o4c] The step limit for this turn (${i} steps) is reached. Do not call any tools. Summarize briefly: what you did, what is done, what is left, and the next step to take.`,
              ),
              tags: [CONTINUATION_TAG],
            },
            callerOnEntry,
          );
        } else {
          break;
        }
      }
      // Steering (C6): what the user typed since the last step goes in before the next request.
      if (i > 0) {
        for (const text of options.takeSteering?.() ?? []) {
          if (!text.trim()) continue;
          this.appendEntry({ ...userInputEntry(`[Typed by the user while you were working:] ${text}`), tags: [STEER_TAG] }, onEntry);
          onEvent({ type: 'info', text: `Steering given to the model: ${text.slice(0, 80)}` });
        }
      }
      checkAborted();
      let response;
      // Fresh per provider call - `<think>` open/close state can't carry over between calls (each
      // call is its own complete-or-not response). Strips literal <think>/</think> markers out of
      // the live preview only (never the persisted record, which still goes through
      // splitThinkBlock() on the complete text below) - a real invariant this codebase already
      // guarantees for the final answer, extended here to cover the streamed preview too (see
      // streamFilter.ts's own doc comment for why this needs to be stateful across chunks).
      const thinkFilter = createThinkTagStripper((text, kind) => {
        this.requestPhases?.output(kind, Date.now());
        onEvent({ type: 'delta', text, kind });
      });
      let streamed = false;
      // §5.7's request-construction hook - the one the four core-tier features actually needed,
      // and the one MCP could never have provided. A hook returns the list to build FROM; it does
      // not touch `this.entries`, so a retrieved entry lives for exactly this request (see
      // `CoreComponent.buildRequest`). Run before the estimate is read, because since 2026-10-22
      // the estimate is of this projection rather than of the whole history; skipped entirely,
      // not merely a no-op pipeline, when nothing is registered.
      await this.refreshRequestProjection(options, warnSeam, false, infoSeam);
      const requestEntries = this.requestProjection?.entries ?? this.entries;
      // Snapshotted right before the request goes out - response.usage.inputTokens (below) will
      // report what was actually sent as of exactly this moment, so this is the estimate value
      // that real count corresponds to. See hybridPromptTokenEstimate()'s own doc comment. The
      // projected figure, not the visible one: it has to describe the same request the real count
      // will describe, or the ratio calibration and the delta anchor are both measuring one thing
      // against another.
      const baseEstimateAtSendTime = this.baseTokenEstimate();
      // Real bug found via direct reproduction (2026-10-03): without this, max_tokens stayed a
      // single static value (half the context window, set once at startup) for every request
      // regardless of prompt size - confirmed live, a single response ran 9+ minutes generating
      // 16,289 tokens straight before the SERVER cut it off at its hard n_ctx (`truncated: 1`),
      // not a clean stop from us. Computed fresh each round from the actual prompt estimate about
      // to be sent, reusing the same safety margin as the hard-stop check below so the model is
      // never even ALLOWED to generate past where that check would refuse the next request anyway
      // - never larger than whatever max_tokens this provider was actually configured with.
      const dynamicMaxTokens = options.contextWindow
        ? Math.max(
            256,
            Math.min(
              // Per-response ceiling. Was contextWindow/2 (matching cli.ts's original static
              // setter) and that turned out to be the single biggest cause of the runaway rounds
              // this whole fix chain was chasing - confirmed with hard numbers from a real run's
              // provider-call log (tmp.tmp3, 2026-10-03): with a small prompt the half-window cap
              // applied, the model was ALLOWED 28,672 output tokens, and it used 28,300 of them in
              // one planning block - taking context from 21K to 49K in a single round, after which
              // every later round is starved and nothing can recover. A single response must never
              // be able to eat half the window.
              //
              // First attempt at this was a flat 8192 ceiling, and that was too tight in the other
              // direction - confirmed live the same day on a 229K window at only 16% use: a
              // write_file with a large `content` got cut off mid-JSON by the cap, which used to
              // crash the turn outright (see parseSseStream's own comment for that half of the
              // fix). 8192 was also the binding constraint on BOTH window sizes, i.e. only 3.6% of
              // a 229K window, throttling legitimate file writes for no benefit. 25% of the window
              // with a 32768 absolute ceiling keeps real file writes workable (14,336 at 57K;
              // 32,768 at 229K) while staying well under the half-window value that caused the
              // original runaway - and this ceiling is only a backstop anyway: the remaining-budget
              // term below is the real constraint as context fills.
              Math.min(MAX_RESPONSE_TOKENS, Math.floor(options.contextWindow / 4)),
              options.contextWindow - this.hybridPromptTokenEstimate(options.modeInstruction) - hardStopReserveTokens(options.contextWindow),
            ),
          )
        : undefined;
      const request: CompletionRequest = {
        systemPrompt: systemPromptForRequest,
        messages: toWireMessages(
          requestEntries,
          // A hook is free to drop a continuation entry; `toWireMessages` ignores ids it cannot
          // find, so that degrades to an ordinary request rather than breaking the projection.
          continuationEntries.map((e) => e.id),
        ),
        tools: toolDefs,
        // The same tools on the summary request, so the cached prefix holds; only the choice changes.
        ...(summarizing ? { toolChoice: 'none' as const } : {}),
        signal: options.signal,
        maxTokens: dynamicMaxTokens,
        // Sent on every iteration of the turn, not just the first: a long tool-calling turn makes
        // many requests, and all of them should reason at the level the user asked for.
        thinkLevel: options.thinkLevel,
        onToken: (delta, kind) => {
          streamed = true;
          this.noteStreamedToken();
          thinkFilter.feed(delta, kind);
        },
        onToolProgress: (toolName, chars) => {
          this.requestPhases?.output('text', Date.now());
          onEvent({ type: 'tool_progress', toolName, chars });
        },
        onPrefillProgress: (prefill) => onEvent({ type: 'prefill_progress', prefill }),
        onServerBusy: () => onEvent({ type: 'server_busy' }),
      };
      const modelSpan = this.span('model', request.purpose ?? 'main');
      this.turnPhases ??= zeroPhases();
      this.requestPhases = new RequestPhases(Date.now());
      try {
        response = await this.provider.complete(request);
        thinkFilter.flush();
        this.endRequestPhases(response.usage?.prefillMs);
        modelSpan.end({
          prompt_tokens: response.usage?.inputTokens,
          cached_tokens: response.usage?.cachedTokens,
          processed_tokens: response.usage?.processedPromptTokens,
          gen_tokens: response.usage?.outputTokens,
          tok_s: response.usage?.tokensPerSecond,
          stop: response.stopReason,
          tool_calls: response.toolCalls.length,
        });
        onProviderCall({ request, response });
        const cacheBreak = diagnoseCacheBreak(this.lastMainRequest, this.lastMainPromptTokens, request, response.usage);
        if (cacheBreak) {
          this.cacheBreaks.push(cacheBreak);
          if (this.cacheBreaks.length > 20) this.cacheBreaks.shift();
          // Logged, not shown: the run log is where a slow turn gets explained.
          onEvent({ type: 'cache_break', text: describeCacheBreak(cacheBreak) });
        }
        this.lastMainRequest = request;
        this.lastMainPromptTokens = response.usage?.inputTokens;
        thinkFilter.flush();
        if (response.usage) {
          const plainEstimateAtSend = baseEstimateAtSendTime + this.overheadTokenEstimate(options.modeInstruction);
          if (plainEstimateAtSend > 0) {
            this.tokenRatio = Math.min(MAX_TOKEN_RATIO, Math.max(MIN_TOKEN_RATIO, response.usage.inputTokens / plainEstimateAtSend));
          }
          this.lastRealPromptTokens = response.usage.inputTokens;
          this.baseEstimateAtLastRealCount = baseEstimateAtSendTime;
          // Only overwritten when a response actually reported a rate, so the footer keeps showing
          // the last real figure across a compaction call or a provider that reports none, rather
          // than blanking mid-turn.
          if (response.usage.tokensPerSecond !== undefined) {
            this.lastTokensPerSecond = response.usage.tokensPerSecond;
          }
          // The response is over, so the live estimate has nothing left to measure: drop it and
          // let the server's exact figure stand until the next response starts streaming.
          this.decayedTokens = 0;
          this.decayedMs = 0;
          this.lastTokenAt = undefined;
        }
      } catch (err) {
        // Checked on the caller's own signal, not the error's name/type - a provider may wrap
        // or rename the underlying abort error (e.g. LocalProvider merges this signal with its
        // own request timeout via AbortSignal.any, so a plain `err.name` check can't tell "the
        // user cancelled" apart from "the provider's own timeout fired" the way this can).
        this.endRequestPhases();
        modelSpan.end({ error: options.signal?.aborted ? 'aborted' : err instanceof Error ? err.name : 'error' });
        if (options.signal?.aborted) {
          this.rollbackTo(lengthBeforeTurn);
          throw new AbortedError(userMessage);
        }
        // The local server cannot answer (not reachable, or still loading its model): this was never a real
        // attempt, so roll the turn back as if it had not been sent and hand the message to the caller, which
        // waits for the server and puts it back in the input box (same contract as AbortedError.prompt).
        if (err instanceof ServerUnavailableError) {
          this.rollbackTo(lengthBeforeTurn);
          err.prompt = userMessage;
        }
        throw err;
      }

      addUsage(this.usage, response.usage);

      // Real bug found via direct reproduction: a response cut off by the provider's own
      // max_tokens cap (most often mid-<think>, before the model ever reaches real content or a
      // tool call) used to fall through silently - same code path as a normal finish, no
      // indication anything was truncated. stopReason alone can't distinguish "hit the cap while
      // thinking" from "hit it after a full, satisfying answer", so this always surfaces - better
      // an occasional over-cautious note than another silent empty turn.
      if (response.stopReason === 'max_tokens') {
        onEvent({
          type: 'warning',
          text: 'Response cut off at the output limit (max_tokens) - continuing from where it stopped.',
        });
      }

      // Per direct instruction 2026-09-26: a local model's inline `<think>...</think>` reasoning
      // is split out of the raw response text here, before it ever reaches history, the final
      // answer, or the caller's onEvent - see `splitThinkBlock()` (contextEntry.ts) for the
      // parsing rule (a closed block captured in full; an unclosed one cut at the next newline
      // rather than swallowing the rest of the message).
      const split = splitThinkBlock(response.content);
      const think = split.think;
      let responseText = split.response;
      // Tool calls the model wrote as text (plan 0006 B2): run them rather than end the turn with a
      // call printed on screen. Never on a cut-off reply - its last call may be incomplete.
      if (this.textToolCallRecovery && response.toolCalls.length === 0 && response.stopReason !== 'max_tokens' && responseText) {
        const recovered = recoverTextToolCalls(responseText, this.tools);
        if (recovered.calls.length > 0) {
          responseText = recovered.text;
          response = { ...response, toolCalls: recovered.calls, stopReason: 'tool_use' };
          onEvent({ type: 'info', text: `Ran ${recovered.calls.length} tool call(s) the model wrote as text (${recovered.calls.map((c) => c.name).join(', ')}).` });
        }
      }
      // A redacted thinking block (Anthropic-only) has no readable text at all - `think` stays
      // empty in that case (there's nothing for splitThinkBlock() to find), but the opaque
      // redacted_thinking data still needs an entry to carry it forward for replay, or it's lost.
      const roundEntries: ContextEntry[] = [];
      if (think || response.redactedThinking) {
        if (think) onEvent({ type: 'think', text: think, streamed });
        const thinkEntry = aiThinkEntry(think ?? '', response.thinkingSignature, response.redactedThinking);
        this.appendEntry(thinkEntry, onEntry);
        roundEntries.push(thinkEntry);
      }
      if (responseText) {
        onEvent({ type: 'text', text: responseText, streamed });
      }

      const isToolUse = response.stopReason === 'tool_use' && response.toolCalls.length > 0;
      const responseEntry = aiResponseEntry(responseText);
      this.appendEntry(responseEntry, onEntry);
      roundEntries.push(responseEntry);

      if (response.repetition && !isToolUse) {
        repetitionStops += 1;
        const firstLine = response.repetition.split('\n')[0].slice(0, 80);
        if (repetitionStops > 2) {
          onEvent({ type: 'warning', text: `Stopped: the model kept repeating itself ("${firstLine}"). Try rephrasing the task or a smaller step.` });
          return responseText;
        }
        onEvent({ type: 'warning', text: `The model started repeating itself ("${firstLine}") - stopped it and asked it to move on.` });
        this.appendEntry(
          {
            ...userInputEntry(`You were repeating the same text over and over ("${firstLine}"). Do not repeat it. Take the next concrete step - a tool call, or your final answer.`),
            tags: [CONTINUATION_TAG],
          },
          onEntry,
        );
        continue;
      }

      // Real bug found via direct reproduction (2026-10-02, a --parallel 4 stress test): a
      // max_tokens cutoff with no tool call used to return here immediately, ending the whole
      // turn - most often caught mid-<think>, before the model ever reached a tool call or a
      // real answer, silently stranding the user with nothing done. Looping back for another
      // provider call instead (same as a tool_use continuation) lets the model pick up where it
      // left off - the cut-off content is already in history via appendEntry above. Bounded by
      // the same maxIterations cap as every other round, so a model that never converges still
      // stops eventually rather than looping forever.
      const isMaxTokensCutoff = response.stopReason === 'max_tokens';
      // Backstop (2026-10-03): an empty completion that isn't a cutoff and isn't a tool call is
      // almost always the model emitting EOS straight away, not a real answer - the turn would
      // otherwise end silently with nothing done. Retry once with an explicit nudge, visibly, and
      // only once per streak (reset whenever real work happens).
      // A short reply ending mid-sentence with no tool call (2026-10-04: "...Now", 17 tokens,
      // end_turn - the turn ended there silently) is the same failure as an empty one. Only counted
      // once the turn has done real tool work, so a plain one-line answer to a question still ends.
      const trimmedReply = responseText.trim();
      const isEmptyReply = trimmedReply === '';
      // Narrow on purpose: only a reply that visibly trails off (a dangling connective or a
      // trailing comma/colon). A normal short final answer after tool work must still end the turn.
      const isMidSentence =
        hadToolWork &&
        trimmedReply.length > 0 &&
        trimmedReply.length < 300 &&
        (/[,;:]$/.test(trimmedReply) ||
          /\b(now|and|or|the|a|an|to|then|next|so|but|let|let's|with|of|for|in|on|is|are|i'll|i'm|we'll)$/i.test(trimmedReply));
      // "Next I will run the tests." and no call (B18): the reply announced work and then stopped.
      // The last sentence, not the last line: "Fixed the parser. Next I will run the tests." is one line.
      const lastLine = trimmedReply.split(/\n|(?<=[.!?])\s+/).filter((l) => l.trim()).pop()?.trim() ?? '';
      const announcedNextStep =
        hadToolWork &&
        trimmedReply.length < 600 &&
        /^(next,? |now,? |then,? )?(i('ll| will| am going to)|let me|let's|next i|now i)\b/i.test(lastLine) &&
        !/\b(done|complete|finished|all set)\b|let me know|if you (want|need|like|have)|happy to/i.test(lastLine);
      const isIncompleteEndTurn = !summarizing && !isToolUse && !isMaxTokensCutoff && (isEmptyReply || isMidSentence || announcedNextStep);
      if (isIncompleteEndTurn && emptyTurnRetries < 1) {
        emptyTurnRetries += 1;
        onEvent({
          type: 'warning',
          text: isEmptyReply
            ? 'The model returned an empty reply - asking it to continue once.'
            : announcedNextStep
              ? 'The model said what it would do next and then stopped - asking it to go ahead once.'
              : 'The model stopped mid-reply - asking it to continue once.',
        });
        this.appendEntry({ ...userInputEntry('Continue with the task.'), tags: [CONTINUATION_TAG] }, onEntry);
        continue;
      }
      if (isToolUse) {
        emptyTurnRetries = 0;
        hadToolWork = true;
      }
      if (!summarizing && !isToolUse && !isMaxTokensCutoff && options.verifyOnStop && changedSinceRun && !verifyNudged && !forbidsRunning(userMessage)) {
        verifyNudged = true;
        onEvent({ type: 'warning', text: 'The model changed files but ran nothing to check them - asking it to verify once.' });
        this.appendEntry(
          {
            ...userInputEntry(
              '[o4c] You changed files but have not run anything since the last change to check it. If there is a way to test or run it, do that now; if not, say why it cannot be checked. Then give your final answer.',
            ),
            tags: [CONTINUATION_TAG],
          },
          onEntry,
        );
        continue;
      }
      if (summarizing || (!isToolUse && !isMaxTokensCutoff)) {
        return responseText;
      }

      // Either way, we're moving past whatever cutoff round was pending (if any) - a tool call or
      // a fresh cutoff both supersede it equally; only re-arm the chain when THIS round is itself
      // another cutoff that might in turn need hiding later.
      hidePendingCutoffChain(roundEntries);
      if (isMaxTokensCutoff) {
        cutoffChain.push(...roundEntries);
      }
      // A continuation that is not continuing has to stop, or the turn livelocks. Found on a real
      // run 2026-10-12: with the per-reply ceiling at 4,096 tokens the model regenerated the SAME
      // 10,011 characters every round - cut off at the same point, hidden by
      // hidePendingCutoffChain, pruned for the same ~2,503 tokens, and retried - forever. Context
      // parked at 11-12K because prune freed exactly what the retry added, and nothing bounded the
      // loop: maxIterations is the only other backstop and it is usually generous.
      //
      // Why it happens: llama-server echoes the prefill back, and those echoed tokens come out of
      // the SAME output budget. Once the cut-off text is long enough to fill the ceiling on its
      // own, re-emitting it consumes the whole allowance and the reply stops in exactly the same
      // place. Smaller windows make it certain, since the ceiling is window/4, but any window can
      // reach it with a long enough reply.
      //
      // Two guards, because they fail differently. An identical reply is proof of no progress and
      // stops at once - it cannot false-positive, which matters because a provider that does NOT
      // echo (Anthropic returns the continuation alone) legitimately sends shorter text each round,
      // so "did it get longer" would be wrong there. The cap is the provider-agnostic backstop for
      // a model that repeats itself inexactly.
      if (isMaxTokensCutoff && response.toolCalls.length === 0) {
        const repeatedItself = responseText === lastCutoffText && responseText.trim() !== '';
        cutoffContinuations += 1;
        lastCutoffText = responseText;
        if (repeatedItself || cutoffContinuations > MAX_CUTOFF_CONTINUATIONS) {
          onEvent({
            type: 'warning',
            text: repeatedItself
              ? 'The model repeated its last reply instead of continuing past the output limit, so this turn stopped rather than retrying forever. Ask for a smaller step, or use /think low to leave more of the reply budget for output.'
              : `Stopped after ${MAX_CUTOFF_CONTINUATIONS} continuations of a reply that kept hitting the output limit. Ask for a smaller step, or use /think low to leave more of the reply budget for output.`,
          });
          return responseText;
        }
      } else {
        // Any round that is not a bare cutoff means real progress - reset, so a later cutoff gets
        // the full allowance again rather than inheriting a streak from earlier in the turn.
        cutoffContinuations = 0;
        lastCutoffText = '';
      }

      // Which entries the NEXT request has to end on, so the server resumes the cut-off sentence
      // instead of starting over. Only a cutoff with no tool call is a continuation: with a tool
      // call the loop runs the tools and the request properly ends on their results. Narrower than
      // `cutoffChain`, which is about reclaiming tokens and takes any cutoff.
      // A cut-off TOOL CALL is not a sentence that can be resumed: its arguments were dropped, so
      // continuing the text only leads the model to start the same oversized call again. Say what
      // happened instead, as a message the next request ends on (found on the tmp4 long run,
      // 2026-11-01). Still counted as a cutoff above, so a model that keeps trying anyway is
      // stopped by the same guard.
      const truncated = isMaxTokensCutoff ? response.truncatedToolCall : undefined;
      if (truncated) {
        const size = truncated.argumentChars.toLocaleString('en-US');
        onEvent({ type: 'warning', text: `A ${truncated.name} call was cut off at the output limit after ${size} characters - asking the model to split it.` });
        this.appendEntry(
          {
            ...userInputEntry(
              `Your ${truncated.name} call was cut off at the output limit after ${size} characters of arguments, so it was not run` +
                (truncated.name === 'write_file' ? ' and the file was not written' : '') +
                '. Split the work into smaller calls - for a large file, several smaller files - each well under that size.',
            ),
            tags: [CONTINUATION_TAG],
          },
          onEntry,
        );
      }
      continuationEntries = isMaxTokensCutoff && response.toolCalls.length === 0 && !truncated ? [...roundEntries] : [];

      for (const original of response.toolCalls) {
        checkAborted();
        // D8: call_tool is the deferred tool it names - checked, approved and run as that tool.
        const deferredNow = this.deferredTools();
        const call =
          original.name === CALL_TOOL && deferredNow.length > 0 && typeof original.input.name === 'string'
            ? { ...original, name: original.input.name, input: (original.input.arguments && typeof original.input.arguments === 'object' ? original.input.arguments : {}) as Record<string, unknown> }
            : original;
        onEvent({ type: 'tool_call', toolName: call.name, toolInput: call.input });
        if (call.name === LOAD_TOOLS && deferredNow.length > 0) {
          this.appendEntry(aiToolCallEntry(call, false), onEntry);
          const answer = this.loadToolsAnswer(call.input);
          onEvent({ type: 'tool_result', toolName: call.name, toolOutput: answer });
          this.appendEntry(aiToolCallResponseEntry(call.id, answer, false), onEntry);
          continue;
        }
        // A near-miss name ("Read_File") resolves when only one tool can be meant (B4).
        const tool = resolveTool(call.name, this.tools);
        // As the model wrote it (call_tool included), so history replays byte-identical (A7).
        this.appendEntry(aiToolCallEntry(original, tool?.mutating), onEntry);
        let output: string;
        let verdict: 'allow' | 'deny' | 'declined' = 'allow';
        let policyAnswer: PolicyAnswer = 'allow';
        // Checked against the schema before approval, so what is approved is what runs (B4).
        const checked = tool && !call.argumentError ? checkArgs(call.input, tool) : { input: call.input, errors: [] };
        const input = checked.input;
        if (call.argumentError) {
          output = `Error: the arguments of this ${call.name} call were not valid JSON (${call.argumentError}), so it was not run. Send the call again with valid JSON arguments.`;
        } else if (!tool && this.wireDefs?.some((d) => d.name === call.name)) {
          output = `${call.name} is not available right now - its server is not connected, or it was switched off. Use another tool.`;
        } else if (!tool) {
          output = unknownToolMessage(call.name, this.tools.map((t) => t.name));
        } else if (checked.errors.length > 0) {
          output = `Error: this ${tool.name} call was not run: ${checked.errors.join('; ')}.`;
        } else if (this.loopGuardEnabled && (output = loopGuard.refuse(tool.name, input) ?? '')) {
          loopGuard.stopped = true;
        } else if (
          options.toolPolicy &&
          ((policyAnswer = await options.toolPolicy(tool, input)), (verdict = typeof policyAnswer === 'string' ? policyAnswer : policyAnswer.verdict)) !== 'allow'
        ) {
          // Worded to match what actually happened - see `toolPolicy`'s own comment on why the
          // difference matters to the model rather than only to the reader.
          const reason = typeof policyAnswer === 'object' ? policyAnswer.reason.trim() : '';
          output =
            verdict === 'declined'
              ? reason
                ? `The user declined this ${call.name} call, so it was not executed, and said why: "${reason}". Take that into account before doing anything else.`
                : `You declined this ${call.name} call, so it was not executed. The tool is available and you may ask for it again.`
              : reason
                ? `Blocked: ${reason}. ${call.name} was not executed. Do not try to get the same effect another way.`
                : `Blocked by the current mode: ${call.name} was not executed.`;
        } else {
          // §5.7's tool-dispatch hook. Reached only on the approved path - every `deny`/`declined`
          // verdict is answered in the branch above - so a core component can intercept a call but
          // can never become a route around the approval gate. This is where the Code Graph
          // answers a `grep` from its index instead of reading files; `runTool` with nothing
          // registered is a direct call to `execute`, no wrapper allocated.
          const toolSpan = this.span('tool', tool.name);
          try {
            output = await this.core.runTool({ tool, input }, () =>
              tool.execute(input, {
                signal: options.signal,
                // Live status only, like 'delta': the UI shows the latest line, nothing is logged (B24).
                onOutput: (text) => onEvent({ type: 'tool_output', toolName: tool.name, text }),
              }),
            );
          } catch (err) {
            toolSpan.end({ error: true });
            throw err;
          }
          toolSpan.end({ bytes: output.length, ...(output.startsWith('Error') ? { error: true } : {}) });
        }
        output = await this.boundToolOutput(output, call.name, options);
        // After bounding, so a truncation can never cut the note off.
        if (tool && this.loopGuardEnabled && !loopGuard.stopped) output += loopGuard.record(tool.name, input, output) ?? '';
        if (tool && !output.startsWith('Error') && !output.startsWith('[o4c] Not run')) {
          if (tool.name === 'run_shell') changedSinceRun = false;
          else if (tool.mutating) changedSinceRun = true;
        }
        onEvent({ type: 'tool_result', toolName: call.name, toolOutput: output });
        this.appendEntry(aiToolCallResponseEntry(call.id, output, tool?.mutating), onEntry);
      }

      if (loopGuard.stopped) {
        onEvent({ type: 'warning', text: 'Stopped this turn: the model kept making the same call and getting the same result. Tell it what to try differently, or rephrase the task.' });
        return responseText;
      }

      // Real bug found via direct user report: the only other maybeCompact() call (above, before
      // this loop) runs once, before this turn's own tool-calling ever starts - it has no way to
      // catch a *single* long turn (many tool calls, no new user message in between) growing past
      // the context limit entirely on its own. Reproduced directly: a 60+-tool-call research turn
      // grew to 114% of the model's context window with zero chance to compact along the way, and
      // crashed on whatever provider request finally exceeded it (`exceed_context_size_error`).
      // Checked here, after this iteration's tool calls are appended and only when the loop is
      // actually going to continue (an `!isToolUse` turn already returned above, so there is no
      // next request to protect) - never at the top of the loop, which was tried first and found
      // to double up with the pre-loop check on iteration 0 specifically: with zero new entries
      // appended between them, an immediate retry of a compaction that the pre-loop check just
      // failed can spuriously "succeed" against a response never meant to be treated as a summary
      // (caught by a regression test - `loopCompaction.test.ts`'s "a failed compaction call is
      // swallowed" - failing an unrelated assertion once the top-of-loop placement was added).
      // Cheap when it doesn't fire (visibleTokenEstimate is an O(1) running counter) - only
      // actually costs anything on the iteration where compaction genuinely needs to happen.
      // Tier 2 first, same cheap-first ordering as the pre-loop check above - safe to call here
      // unconditionally (unlike tier 3's async retry hazard above): it's synchronous, can't fail,
      // and already-pruned pairs are skipped, so calling it again with zero new entries since the
      // last pass is simply a cheap, correct no-op.
      if (options.contextWindow) {
        const compactionSettings = options.compactionSettings ?? compactionSettingsForWindow(options.contextWindow);
        this.maybeMicroCompact(options.contextWindow, compactionSettings, onEvent, onEntry, options.modeInstruction);
        await this.maybeCompact(
          options.contextWindow,
          compactionSettings,
          onEvent,
          onEntry,
          onProviderCall,
          options.signal,
          options.modeInstruction,
          options.thinkLevel,
        );
        await pauseAndCompactIfOverEighty();
        const hardStop = hardStopMessage();
        if (hardStop) {
          onEvent({ type: 'warning', text: hardStop });
          return responseText;
        }
      }
    }

    throw new MaxIterationsError(maxIterations);
  }
}
