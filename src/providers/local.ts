import { readFile } from 'node:fs/promises';
import { parseRetryAfter, ProviderHttpError } from './retry.js';
import { extname } from 'node:path';
import { createPrefillEchoFilter } from './prefillEcho.js';
import {
  DEFAULT_THINK_CAPS,
  localThinkParams,
  parseSupportedEfforts,
  type LocalThinkParams,
  type ThinkCaps,
} from '../agent/thinkLevel.js';
import { jsonError, repairJson } from './jsonRepair.js';
import { RepetitionDetector } from './repetition.js';
import { samplingFor } from '../agent/sampling.js';
import type {
  CompletionRequest,
  CompletionResponse,
  LLMProvider,
  Message,
  StopReason,
  ToolCall,
  Usage,
  PrefillProgress,
} from './types.js';
import { ServerUnavailableError } from './types.js';

interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ContentPart[] | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

const MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

async function toImageDataUri(path: string): Promise<string> {
  const mime = MIME_TYPES[extname(path).toLowerCase()] ?? 'image/png';
  const data = await readFile(path);
  return `data:${mime};base64,${data.toString('base64')}`;
}

/**
 * What happens to an assistant message's reasoning on the way to llama-server (plan 0006 A7, A14):
 * - `all` (default): sent as `reasoning_content` on every assistant message. The chat template
 *   renders it back inside `<think>` exactly as the model generated it, and - checked with
 *   `/apply-template` on Qwen3.8, 2026-11-02 - it renders earlier turns' reasoning too, so the
 *   rendering of a message never changes later and the server reuses its cache across both tool
 *   rounds and user turns.
 * - `current-turn`: only after the last user message. Fewer tokens, but each new user turn
 *   re-renders the previous turn without its reasoning, re-processing it once.
 * - `none`: never sent.
 * - `all-as-text`: the pre-A7 behaviour - prepended to `content` as plain text, which never
 *   matches what the model generated and is re-processed every tool round.
 */
export type LocalReasoningReplay = 'all' | 'current-turn' | 'none' | 'all-as-text';

export async function toOpenAIMessages(
  systemPrompt: string | undefined,
  messages: Message[],
  reasoningReplay: LocalReasoningReplay = 'all',
): Promise<OpenAIMessage[]> {
  const result: OpenAIMessage[] = [];
  if (systemPrompt) result.push({ role: 'system', content: systemPrompt });
  let lastUser = -1;
  messages.forEach((m, i) => {
    if (m.role === 'user') lastUser = i;
  });

  for (const [index, msg] of messages.entries()) {
    if (msg.role === 'user') {
      if (msg.images && msg.images.length > 0) {
        const parts: ContentPart[] = [{ type: 'text', text: msg.content }];
        for (const path of msg.images) {
          parts.push({ type: 'image_url', image_url: { url: await toImageDataUri(path) } });
        }
        result.push({ role: 'user', content: parts });
      } else {
        result.push({ role: 'user', content: msg.content });
      }
    } else if (msg.role === 'assistant') {
      const toolCalls = (msg.toolCalls ?? []).map((call) => ({
        id: call.id,
        type: 'function' as const,
        function: { name: call.name, arguments: JSON.stringify(call.input) },
      }));
      const reasoning = msg.reasoning || undefined;
      const content =
        reasoningReplay === 'all-as-text' && reasoning ? [reasoning, msg.content].filter(Boolean).join('\n\n') : msg.content;
      result.push({
        role: 'assistant',
        content: content || null,
        ...(reasoning && (reasoningReplay === 'all' || (reasoningReplay === 'current-turn' && index > lastUser)) ? { reasoning_content: reasoning } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
    } else if (msg.role === 'tool') {
      result.push({ role: 'tool', content: msg.content, tool_call_id: msg.toolCallId ?? '' });
    }
  }

  return result;
}

function mapStopReason(reason: string): StopReason {
  if (reason === 'tool_calls') return 'tool_use';
  if (reason === 'length') return 'max_tokens';
  return 'end_turn';
}

// A single flat timeout covering the whole request (5 min, then 20 min) was the wrong shape
// either way: real generation on a large (100K+) context can legitimately run long even at a
// healthy ~80 tokens/sec, so any fixed wall-clock cap either kills a healthy turn or - once
// raised far enough to stop doing that - stops meaningfully catching a real hang at all. Split
// into two different questions instead, matching what's actually being waited on at each point:
//
// - "did the server ever start responding" (DEFAULT_CONNECT_TIMEOUT_MS) - covers fetch() up to
//   the response headers. Stays generous: PHOEBE only serves one request at a time
//   (--parallel 1), so time-to-first-byte legitimately includes queuing behind whatever another
//   tool (Hermes, opencode) is already generating, not just this project's own load.
// - "is the model still producing output, right now" (DEFAULT_IDLE_TIMEOUT_MS) - covers the gap
//   between successive stream chunks once streaming has actually started (withIdleTimeout,
//   below). Resets on every chunk, so an actively-streaming response never trips it no matter how
//   long the total turn runs - only real silence (a crashed/deadlocked server mid-response) does.
//   Short by comparison, since continuous token output shouldn't go quiet for minutes at a time.
//
// Both configurable via config.json's connectTimeoutMs/idleTimeoutMs (cli.ts), same "no CLI flag"
// shape as contextWindow/localApiKey - these are the fallbacks when unset. Either can also be set
// to 0 or negative to disable that phase's timeout entirely (see complete()'s own comments) -
// distinct from "unset," which still falls back to the default here, not to "no timeout."
const DEFAULT_CONNECT_TIMEOUT_MS = 20 * 60_000;
const DEFAULT_IDLE_TIMEOUT_MS = 2 * 60_000;
// Only used when contextWindow isn't configured (no maxTokens override reaches the constructor) -
// matches the flat cap this replaced, so an unconfigured setup behaves exactly as before.
const DEFAULT_MAX_TOKENS = 4096;

/**
 * Queries the server's own `/v1/models` for the id of whatever it actually has loaded - the
 * `-m`/`--model` CLI value means nothing to `LocalProvider.complete()` (it never sends a `model`
 * field at all, since llama-server only ever has one model loaded and doesn't need one), so
 * without this, the status bar/`/context` display would show a meaningless default model name
 * (e.g. the CLI's hardcoded Anthropic default) instead of what's actually being talked to.
 * Best-effort: returns undefined on any failure (server down, non-OpenAI-compatible response,
 * timeout) so a display-only lookup never blocks startup or crashes it.
 */
export type ServerStatus = 'up' | 'loading' | 'down';

export interface ServerProbe {
  status: ServerStatus;
  /** The served model's id, when the server is up and says so. */
  model?: string;
  /** The server's real context size (`/props` n_ctx - per slot, which is what one conversation gets). */
  contextWindow?: number;
  /** `/props` `total_slots` - how many requests the server serves at once (plan 0006 A19). */
  totalSlots?: number;
  /** It answered 401/403: up, but the key was missing or wrong. */
  keyRefused?: true;
}

/**
 * Asks the local server how it is doing, in one place: `down` (nothing answered - powered off, still booting,
 * wrong address), `loading` (it answered but is still loading the model: llama-server replies 503), or `up`
 * with the model id and context size. Any other HTTP answer, even a 404 from a server without `/props`, counts
 * as up - only a failure to connect or a silent timeout is `down`. Never throws.
 */
export async function probeLocalServer(baseUrl: string, apiKey?: string): Promise<ServerProbe> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/props`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    return { status: 'down' };
  }
  if (response.status === 503) return { status: 'loading' };
  if (response.status === 401 || response.status === 403) return { status: 'up', keyRefused: true };
  let contextWindow: number | undefined;
  let totalSlots: number | undefined;
  if (response.ok) {
    try {
      const data = (await response.json()) as { default_generation_settings?: { n_ctx?: number }; total_slots?: number };
      const nCtx = data.default_generation_settings?.n_ctx;
      if (typeof nCtx === 'number' && nCtx > 0) contextWindow = nCtx;
      if (typeof data.total_slots === 'number' && data.total_slots > 0) totalSlots = data.total_slots;
    } catch {
      // an unparseable /props just means no context size; the server itself is up
    }
  }
  return { status: 'up', model: await fetchLocalModelId(baseUrl, apiKey), contextWindow, ...(totalSlots ? { totalSlots } : {}) };
}

/** True for the error fetch() raises when it could not reach the server at all (connection refused, host or
 * network unreachable, DNS failure) - as opposed to a timeout or a deliberate abort. */
function isUnreachable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return false;
  const code = (err as { cause?: { code?: string } }).cause?.code ?? '';
  return err instanceof TypeError || ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET'].includes(code);
}

/**
 * Discovers what reasoning controls this model's chat template actually honours, so `/think` can
 * send only parameters that will work. Two steps, both cheap, both before any generation:
 *
 * 1. `/props` reports `chat_template_caps.supports_reasoning_effort` and carries the whole
 *    `chat_template`. The first is the gate; the second tells us whether `enable_thinking` exists
 *    (the only way to express `nothink`).
 * 2. A single request with a deliberately invalid `reasoning_effort` and `max_tokens: 1`. The
 *    template raises while rendering - **measured at 0.01s, no decode, no slot time** - and names
 *    the accepted set in the error, which `parseSupportedEfforts()` reads. Asking the model beats
 *    maintaining a per-model registry that would go stale.
 *
 * Never throws: a server that cannot be probed (down, not llama.cpp, no `/props`) falls back to
 * `DEFAULT_THINK_CAPS`, so `/think` keeps working with Qwen3's shape rather than silently losing
 * every level. That is the right default here and the wrong one in general - the caller caches the
 * result per model id, so a genuinely different model gets probed once and remembered.
 *
 * `supportsBudget` is assumed rather than probed: `reasoning_budget_tokens` is a llama-server
 * feature, not a template one, so there is nothing in `/props` to read and the only honest test
 * would be two full generations compared for length. The failure mode is mild - on a server without
 * it the field is ignored and the levels degrade to effort steering - against a probe that would
 * cost two slow requests at every launch.
 */
export async function probeThinkCaps(baseUrl: string, apiKey?: string): Promise<ThinkCaps> {
  try {
    const propsResponse = await fetch(`${baseUrl}/props`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(5000),
    });
    if (!propsResponse.ok) return DEFAULT_THINK_CAPS;
    const props = (await propsResponse.json()) as {
      chat_template?: string;
      chat_template_caps?: { supports_reasoning_effort?: boolean };
    };

    const template = props.chat_template ?? '';
    const supportsEnableThinking = template.includes('enable_thinking');
    if (!props.chat_template_caps?.supports_reasoning_effort) {
      return { efforts: [], supportsEnableThinking, supportsBudget: true };
    }

    const probe = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'x' }],
        max_tokens: 1,
        // Deliberately not a real level, and namespaced so it is obvious in a server log what this
        // request was for if anyone ever goes looking.
        reasoning_effort: '__o4c_capability_probe__',
      }),
      signal: AbortSignal.timeout(10_000),
    });
    // The useful outcome is the REJECTION: a server that accepts this sentinel is not validating
    // efforts at all, so nothing can be learned and the defaults stand.
    if (probe.ok) return DEFAULT_THINK_CAPS;
    const efforts = parseSupportedEfforts(await probe.text());
    return { efforts, supportsEnableThinking, supportsBudget: true };
  } catch {
    return DEFAULT_THINK_CAPS;
  }
}

export async function fetchLocalModelId(baseUrl: string, apiKey?: string): Promise<string | undefined> {
  try {
    const response = await fetch(`${baseUrl}/v1/models`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return undefined;
    const data = (await response.json()) as { data?: Array<{ id?: string }> };
    return data.data?.[0]?.id;
  } catch {
    return undefined;
  }
}

/**
 * Queries the server's own `/props` for the real context window it's actually running with
 * (`default_generation_settings.n_ctx`) - confirmed directly against a live PHOEBE server, not
 * assumed from docs (`curl .../props` returned `229376` here, matching what had previously only
 * been a hand-entered `contextWindow` in config.json). Without this, a user who never manually
 * sets that config key gets no context-window display or compaction trigger at all - the exact
 * gap behind a real silent-hang incident (a large-codebase search grew past the model's usable
 * context with no warning). Best-effort, same shape as `fetchLocalModelId`: undefined on any
 * failure (server down, older llama-server without this field, timeout) so a display-only lookup
 * never blocks startup or crashes it. A manually-configured `contextWindow` in config.json still
 * takes precedence over this when both are present - this is the fallback, not an override.
 */
export async function fetchLocalContextWindow(baseUrl: string, apiKey?: string): Promise<number | undefined> {
  try {
    const response = await fetch(`${baseUrl}/props`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return undefined;
    const data = (await response.json()) as { default_generation_settings?: { n_ctx?: number } };
    const nCtx = data.default_generation_settings?.n_ctx;
    return typeof nCtx === 'number' && nCtx > 0 ? nCtx : undefined;
  } catch {
    return undefined;
  }
}

export class LocalProvider implements LLMProvider {
  readonly name: string;
  /**
   * A hosted OpenAI-compatible endpoint (session/endpoints.ts) rather than a llama.cpp-style
   * server: the request carries only standard fields - a strict API rejects llama-server's
   * extensions (`id_slot`, `return_progress`, `reasoning_control`, `grammar`, the reasoning
   * budget) - and names its model, and the llama-only side calls (token count, slot status, end
   * reasoning) are not made. Its key is only ever its own: no O4C_LOCAL_API_KEY fallback, which
   * would hand the local server's key to a third party.
   */
  private readonly hosted: boolean;
  /** How errors name the server: "Local server", or the endpoint by name. */
  private readonly label: string;
  private readonly chatPath: string;
  private readonly extraHeaders: Record<string, string>;
  private baseUrl: string;
  private connectTimeoutMs: number;
  private idleTimeoutMs: number;
  // Optional: most self-hosted llama-server instances don't require one (unlike Anthropic's,
  // which is mandatory - see AnthropicProvider). Only sent as a header when actually set, so a
  // server running without --api-key is unaffected either way. Env-var fallback only, no CLI
  // flag - matches ANTHROPIC_API_KEY's own convention, and keeps the key out of process.argv
  // (visible to anything that can list processes on the machine) and out of the args rebuilt by
  // cli.ts's spawnRestart for /clear, /resume - those already inherit the parent's full
  // environment, so the env var survives a restart for free without needing to be threaded
  // through as an explicit arg.
  private apiKey: string | undefined;
  // Per-request output cap - was a flat 4096 regardless of the model's real context size, which
  // silently truncated any turn whose <think> reasoning alone ran past it (real bug, found via
  // direct reproduction against PHOEBE: the turn just ended with an empty answer, no error, no
  // work done). Set from config.json's own contextWindow (cli.ts), not guessed here.
  private maxTokens: number;
  // Thinking-token cap sent as llama-server's per-request `reasoning_budget_tokens` (verified live
  // against the server: a 1000 budget cut reasoning from ~12K to ~4K chars). Off unless set in
  // config.json, since other OpenAI-compatible servers do not implement this field.
  private reasoningBudgetTokens: number | undefined;
  /** What this model's chat template actually accepts, from the startup probe - see
   * `probeThinkCaps()`. Defaults to Qwen3's shape so a server that cannot be probed still gets
   * working `/think` levels rather than none. */
  private thinkCaps: ThinkCaps;
  private reasoningReplay: LocalReasoningReplay;
  private modelId: string | undefined;
  private samplingConfig: unknown;

  constructor(
    options: {
      baseUrl?: string;
      connectTimeoutMs?: number;
      idleTimeoutMs?: number;
      apiKey?: string;
      maxTokens?: number;
      reasoningBudgetTokens?: number;
      thinkCaps?: ThinkCaps;
      reasoningReplay?: LocalReasoningReplay;
      /** Served model id (from /v1/models), to pick its sampling profile. */
      modelId?: string;
      /** config.json `localSampling`, overriding the known profiles. */
      sampling?: unknown;
      /** Server slots from the startup probe (`total_slots`); 2+ enables slot pinning (A19). */
      slots?: number;
      /** The endpoint's name, for a hosted OpenAI-compatible API (see `hosted`). */
      hosted?: string;
      /** Hosted only: the chat path after `baseUrl` when it is not `/v1/chat/completions` (GitHub Copilot's has no `/v1`). */
      chatPath?: string;
      /** Hosted only: headers the API wants on every request (GitHub Copilot's client identification). */
      headers?: Record<string, string>;
    } = {},
  ) {
    this.hosted = options.hosted !== undefined;
    this.name = options.hosted ?? 'local';
    this.label = options.hosted !== undefined ? `Endpoint "${options.hosted}"` : 'Local server';
    this.chatPath = (this.hosted && options.chatPath) || '/v1/chat/completions';
    this.extraHeaders = this.hosted ? (options.headers ?? {}) : {};
    this.setSlots(options.slots);
    this.modelId = options.modelId;
    this.samplingConfig = options.sampling;
    // A hosted API gets no reasoning back: `reasoning_content` on an assistant message is a
    // llama-server extension a strict API may refuse.
    this.reasoningReplay = this.hosted ? 'none' : (options.reasoningReplay ?? 'all');
    this.reasoningBudgetTokens = options.reasoningBudgetTokens;
    this.thinkCaps = options.thinkCaps ?? DEFAULT_THINK_CAPS;
    this.baseUrl = options.baseUrl ?? 'http://localhost:8080';
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.apiKey = this.hosted ? options.apiKey : (options.apiKey ?? process.env.O4C_LOCAL_API_KEY);
    this.maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
  }

  /**
   * The part of the request body that decides the rendered prompt: messages, tools and the
   * thinking switches. Shared by `complete` and `countTokens`, because the server's count is exact
   * only for the identical body (verified: 266 = 266 with thinking off, 302 = 302 with it on).
   */
  private async promptBody(request: CompletionRequest): Promise<Record<string, unknown>> {
    return {
      messages: await toOpenAIMessages(request.systemPrompt, request.messages, this.reasoningReplay),
      tools: request.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.inputSchema },
      })),
      // `/think` wins when the turn carries a level (the live setting the user just chose);
      // config.json's static `reasoningBudgetTokens` is the floor otherwise - see thinkParams().
      ...this.thinkParams(request),
    };
  }

  /** The whole request for a hosted endpoint: standard OpenAI Chat Completions fields only. */
  private async hostedBody(request: CompletionRequest): Promise<Record<string, unknown>> {
    const tools = request.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }));
    return {
      model: this.modelId,
      messages: await toOpenAIMessages(request.systemPrompt, request.messages, this.reasoningReplay),
      // An empty list is a 400 on OpenAI's own API; no tools is said by leaving it out.
      ...(tools.length ? { tools } : {}),
      max_tokens: request.maxTokens ?? this.maxTokens,
      ...(request.toolChoice ? { tool_choice: request.toolChoice } : {}),
      ...(request.responseSchema ? { response_format: { type: 'json_schema', json_schema: { name: 'answer', schema: request.responseSchema } } } : {}),
      stream: true,
      stream_options: { include_usage: true },
    };
  }

  /**
   * The exact prompt size of `request` as the server would render it (plan 0006 A14), from
   * llama-server's `/v1/chat/completions/input_tokens` - no slot needed, answered in ~25 ms.
   * Undefined when the server cannot say; callers fall back to their estimate.
   */
  async countTokens(request: CompletionRequest): Promise<number | undefined> {
    if (this.hosted) return undefined;
    try {
      const response = await fetch(`${this.baseUrl}/v1/chat/completions/input_tokens`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}) },
        body: JSON.stringify(await this.promptBody(request)),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return undefined;
      const data = (await response.json()) as { input_tokens?: number };
      return typeof data.input_tokens === 'number' ? data.input_tokens : undefined;
    } catch {
      return undefined;
    }
  }

  /** The prompt exactly as the server's chat template renders `request` (`/apply-template`) - for
   * `scripts/cache-diff.mjs`, which finds the first byte where two requests' renderings part. */
  async renderPrompt(request: CompletionRequest): Promise<string | undefined> {
    try {
      const response = await fetch(`${this.baseUrl}/apply-template`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}) },
        body: JSON.stringify(await this.promptBody(request)),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) return undefined;
      const data = (await response.json()) as { prompt?: string };
      return data.prompt;
    } catch {
      return undefined;
    }
  }

  /** The server's slot count (`/props` `total_slots`, from the startup probe); 1 = no pinning. */
  private slots = 1;

  /** Stop a stream that is repeating itself (B17); config `repetitionAbort`, default on. */
  repetitionGuard = true;

  /** Set from the startup probe, and again when a server that was down comes back (A19). */
  setSlots(count: number | undefined): void {
    this.slots = count && count > 0 ? count : 1;
  }

  /** The id of the completion now streaming, for endReasoning(); set from its first chunk. */
  private liveCompletionId: string | undefined;

  async endReasoning(): Promise<boolean> {
    const id = this.liveCompletionId;
    if (!id || this.hosted) return false;
    try {
      const response = await fetch(`${this.baseUrl}/v1/chat/completions/control`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}) },
        body: JSON.stringify({ id, action: 'reasoning_end' }),
        signal: AbortSignal.timeout(5000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /** Whether any of the server's slots is processing a request right now (`GET /slots`). False
   * whenever the answer is unknown - the caller only uses it to word a status line. */
  private async slotBusy(): Promise<boolean> {
    if (this.hosted) return false;
    try {
      const response = await fetch(`${this.baseUrl}/slots`, {
        headers: this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {},
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) return false;
      const slots = (await response.json()) as Array<{ is_processing?: boolean }>;
      return Array.isArray(slots) && slots.length > 0 && slots.every((s) => s.is_processing === true);
    } catch {
      return false;
    }
  }

  /** Lets the app raise or lower the reply limit once it learns the real context size - e.g. when the server
   * was down at launch and its size was unknown until it came back. */
  setMaxTokens(maxTokens: number): void {
    this.maxTokens = maxTokens;
  }

  /** Same reason as `setMaxTokens`: the capability probe can only run once the server is actually
   * up, which may be after construction (server down at launch, `/think` asked to re-check). */
  setThinkCaps(caps: ThinkCaps): void {
    this.thinkCaps = caps;
  }

  /**
   * The reasoning fields for this request. `/think`'s level, when the turn carries one, is
   * translated by `localThinkParams()` - which knows the measured budget ladder, pairs it with the
   * template's own effort string, caps it at the output ceiling, and never emits the broken zero
   * budget. Without a level this falls back to `config.json`'s static `reasoningBudgetTokens`,
   * exactly as before this command existed, so an un-configured run is unchanged.
   */
  private thinkParams(request: CompletionRequest): LocalThinkParams {
    if (request.thinkLevel) {
      return localThinkParams(request.thinkLevel, this.thinkCaps, request.maxTokens ?? this.maxTokens);
    }
    return this.reasoningBudgetTokens ? { reasoning_budget_tokens: this.reasoningBudgetTokens } : {};
  }

  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    // Own controller, not just AbortSignal.timeout() directly - its timer is explicitly cleared
    // the moment fetch() resolves (success or failure), below, so it can only ever fire while
    // still waiting for a response to start. Left un-cleared, the same fixed-deadline signal
    // would stay attached to the response body too (that's how fetch's signal works for its whole
    // lifecycle) and abort an actively-streaming turn just for having run past this deadline in
    // total - exactly the flat-timeout behavior this split replaces. Combined with the caller's
    // own signal so the user can still cancel early on demand (e.g. Escape while "Thinking..." is
    // showing) - covers cancellation for the whole request, not just this connect phase.
    //
    // 0 or negative means "no timeout at all" - `connectController` (and its timer) are simply
    // never created, so fetch() only ever aborts via request.signal, never on its own. An
    // explicit opt-out, not a huge-number workaround, for whoever would genuinely rather wait
    // forever than risk a false-positive abort.
    const connectController = this.connectTimeoutMs > 0 ? new AbortController() : undefined;
    const connectTimer = connectController
      ? setTimeout(
          () =>
            connectController.abort(
              Object.assign(
                new Error(
                  `${this.label} did not respond within ${Math.round(this.connectTimeoutMs / 1000)}s - it may be busy with another request, or the model may be stuck generating. Try again, or check the ${this.hosted ? 'endpoint' : 'local server'}.`,
                ),
                { name: 'TimeoutError' },
              ),
            ),
          this.connectTimeoutMs,
        )
      : undefined;
    const connectSignal = connectController
      ? request.signal
        ? AbortSignal.any([connectController.signal, request.signal])
        : connectController.signal
      : request.signal;

    // Started before the request is sent: a request queued behind another client gets no response
    // headers until its turn, so a timer started after them would never fire in time.
    // Nothing back after 1 s (an unqueued request's first progress chunk arrives in ~20 ms): ask the server whether another client holds its slot, so a queued
    // request can say so instead of spinning silently (A13). Best-effort, never blocks the request.
    let firstChunk = false;
    const busyTimer = request.onServerBusy
      ? setTimeout(() => {
          if (firstChunk) return;
          void this.slotBusy().then((busy) => {
            if (busy && !firstChunk) request.onServerBusy?.();
          });
        }, 1000)
      : undefined;
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${this.chatPath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this.extraHeaders,
          ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify(this.hosted ? await this.hostedBody(request) : {
          ...(await this.promptBody(request)),
          // Per-request override preferred when given - see CompletionRequest.maxTokens's own
          // doc comment for the exact mid-generation truncation bug this closes.
          max_tokens: request.maxTokens ?? this.maxTokens,
          // Plan 0006 A18: the model's recommended sampling for this level, when one is known.
          ...(samplingFor(this.modelId, request.thinkLevel, this.samplingConfig) ?? {}),
          ...(request.toolChoice ? { tool_choice: request.toolChoice } : {}),
          ...(request.responseSchema ? { response_format: { type: 'json_schema', json_schema: { schema: request.responseSchema } } } : {}),
          ...(request.grammar ? { grammar: request.grammar } : {}),
          ...(this.slots >= 2 ? { id_slot: request.purpose === 'side' ? 1 : 0 } : {}),
          ...(request.onPrefillProgress ? { return_progress: true } : {}),
          // Lets endReasoning() stop thinking mid-stream (A17); a sampler setting, not part of the
          // rendered prompt, so the cache is unaffected.
          ...(request.onToken ? { reasoning_control: true } : {}),
          stream: true,
          // Without this, a streaming response omits usage entirely (the standard OpenAI-API
          // convention llama-server also implements - confirmed directly against its source,
          // `tools/server/server-schema.cpp`'s `stream_options.include_usage` field) - losing
          // token-usage reporting would be a real regression from the non-streaming behavior this
          // replaces, not an acceptable side effect of adding streaming.
          stream_options: { include_usage: true },
        }),
        signal: connectSignal,
      });
    } catch (err) {
      // The server could not be reached at all: say so with a type the app acts on (it waits for the server and
      // puts the message back), rather than a bare "fetch failed". A deliberate cancel or the connect timeout
      // (the server answered the connection but not the request) keep their own handling.
      if (busyTimer) clearTimeout(busyTimer);
      if (request.signal?.aborted || !isUnreachable(err)) throw err;
      throw new ServerUnavailableError(`${this.hosted ? this.label : 'The local server'} at ${this.baseUrl} is not reachable.`, false);
    } finally {
      // Whether fetch resolved, rejected, or was aborted - either way this timer must never fire
      // again after this point (see connectController's own comment for why). A TimeoutError
      // rejection here already carries the friendly message set at abort time, nothing to catch.
      if (connectTimer) clearTimeout(connectTimer);
    }

    if (!response.ok) {
      if (response.status === 401) {
        throw new Error(
          this.apiKey
            ? `${this.label} rejected the API key (401) - it may have changed or been rotated on the server.`
            : this.hosted
              ? `${this.label} requires an API key (401) - run /endpoint-add again to give it one.`
              : `Local server requires an API key (401) - set the O4C_LOCAL_API_KEY environment variable.`,
        );
      }
      const body = await response.text();
      if (response.status === 503 && /loading/i.test(body)) {
        throw new ServerUnavailableError('The local server is still loading the model.', true);
      }
      // F1: typed, so RetryingProvider can tell a 429/5xx (worth another try) from a bad request.
      throw new ProviderHttpError(`${this.label} error (status ${response.status}): ${body}`, response.status, parseRetryAfter(response.headers.get('retry-after')));
    }

    if (!response.body) {
      throw new Error(`${this.label} returned no response body to stream from.`);
    }

    // Real generation happens here, not in the fetch() above - a big turn on a large context can
    // spend most of its time in this stream, not in getting a response header back. Guarded by
    // idle time (withIdleTimeout), not total duration - see the DEFAULT_*_TIMEOUT_MS comment for
    // why - and still cancellable via request.signal directly (unrelated to connectController,
    // which is already neutralized by the clearTimeout above by the time execution reaches here).
    // Real bug, found via direct user report: a 25-minute local-model turn surfaced "Unexpected
    // error: The operation was aborted due to timeout" instead of a friendly message - this call
    // used to sit outside any try/catch entirely, so a timeout landing here (mid-stream, not at
    // connect) reached the caller as a raw, unhandled error instead of withIdleTimeout's own
    // already-friendly one.
    //
    // 0 or negative disables this the same way as connectTimeoutMs above - the raw body is passed
    // straight through, unwrapped, so there's no timer left running to ever fire at all.
    const idleBody = this.idleTimeoutMs > 0 ? withIdleTimeout(response.body, this.idleTimeoutMs) : response.body;
    // A request ending on an assistant message is a prefill continuation, and llama-server echoes
    // that prefill back at the head of the stream. Suppressed from the DISPLAY stream only - the
    // `content` returned below is still the full text, which is what history needs. See
    // prefillEcho.ts and docs/plans/0003, "Trailing assistant: settled live".
    const lastMessage = request.messages[request.messages.length - 1];
    const prefill = lastMessage?.role === 'assistant' ? lastMessage.content : '';
    const streamOnToken =
      prefill && request.onToken ? createPrefillEchoFilter(prefill, request.onToken) : request.onToken;
    const onProgress = (p: PrefillProgress) => {
      firstChunk = true;
      request.onPrefillProgress?.(p);
    };
    let parsed;
    try {
      parsed = await parseSseStream(
        idleBody,
        streamOnToken ? (d, k) => ((firstChunk = true), streamOnToken(d, k)) : undefined,
        request.onToolProgress,
        onProgress,
        (id) => {
          this.liveCompletionId = id;
        },
        this.repetitionGuard ? new RepetitionDetector() : undefined,
      );
    } finally {
      if (busyTimer) clearTimeout(busyTimer);
      this.liveCompletionId = undefined;
    }
    const { content, toolCalls, truncatedToolCall, finishReason, usage, repetition } = parsed;
    return {
      content,
      toolCalls,
      stopReason: mapStopReason(finishReason),
      usage,
      ...(truncatedToolCall ? { truncatedToolCall } : {}),
      ...(repetition ? { repetition } : {}),
    };
  }
}

/**
 * Wraps a response body stream so a gap of `idleMs` between successive chunks - not the stream's
 * total duration - is what counts as "stuck." Resets on every chunk read, so an actively
 * streaming response never trips it no matter how long the turn runs in total; only the server
 * actually going quiet (crashed or deadlocked mid-response) does. The underlying reader is
 * cancelled when that happens, so the stalled connection doesn't linger after this gives up on it.
 */
function withIdleTimeout(body: ReadableStream<Uint8Array>, idleMs: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      // Definite-assignment: the Promise executor below runs synchronously (per spec), so this is
      // always set before it's read - TS's control-flow analysis just can't see through `new
      // Promise()` to know that.
      let timer!: ReturnType<typeof setTimeout>;
      let timedOut = false;
      const idle = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(
            Object.assign(
              new Error(
                `Local server produced no output for ${Math.round(idleMs / 1000)}s - the model may be stuck generating. Try again, or check the local server.`,
              ),
              { name: 'TimeoutError' },
            ),
          );
        }, idleMs);
      });
      try {
        const result = await Promise.race([reader.read(), idle]);
        if (result.done) controller.close();
        else controller.enqueue(result.value);
      } catch (err) {
        if (timedOut) void reader.cancel(err).catch(() => {});
        throw err;
      } finally {
        clearTimeout(timer);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
}

interface StreamedOpenAIChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      // llama-server's own reasoning-model extension (`reasoning_format: "deepseek"`, confirmed
      // directly against a real streamed response from this project's own PHOEBE server) - this
      // model's `<think>...</think>` reasoning arrives through this separate field entirely, not
      // inline in `content` the way `splitThinkBlock()` (contextEntry.ts) expects. Real bug found
      // via direct user report ("thinking seems to stop"): every reasoning token was silently
      // dropped before this field was read at all, which for a model that reasons at length
      // before its first real content/tool call meant long stretches of genuine work produced
      // zero visible output - indistinguishable from a hang.
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  };
  /** llama-server's own timing block, sent on the final chunk alongside `usage` (not part of the
   * OpenAI API - an llama.cpp extension). `predicted_per_second` is decode throughput with prefill
   * excluded, which is what the status bar shows; `prompt_per_second` is prefill and is deliberately
   * ignored, being a one-off that says nothing about how fast the answer is arriving. */
  id?: string;
  /** llama-server `return_progress`: sent during prefill. */
  prompt_progress?: { total: number; cache?: number; processed?: number; time_ms?: number };
  timings?: {
    predicted_per_second?: number;
    cache_n?: number;
    prompt_n?: number;
    prompt_ms?: number;
    draft_n?: number;
    draft_n_accepted?: number;
  };
}

/** The final chunk's `timings` block as `Usage` fields - only the ones actually present, so a server
 * that does not send one leaves it undefined rather than a fabricated 0. Exported for tests. */
export function timingsToUsage(timings: StreamedOpenAIChunk['timings'], cachedFromUsage?: number): Partial<Usage> {
  const out: Partial<Usage> = {};
  const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  if (num(timings?.cache_n)) out.cachedTokens = timings.cache_n;
  else if (num(cachedFromUsage)) out.cachedTokens = cachedFromUsage;
  if (num(timings?.prompt_n)) out.processedPromptTokens = timings.prompt_n;
  if (num(timings?.prompt_ms)) out.prefillMs = timings.prompt_ms;
  if (num(timings?.draft_n)) out.draftTokens = timings.draft_n;
  if (num(timings?.draft_n_accepted)) out.draftAccepted = timings.draft_n_accepted;
  return out;
}

interface ParsedStream {
  content: string;
  toolCalls: ToolCall[];
  /** A call dropped because its arguments never finished - see `CompletionResponse`. */
  truncatedToolCall?: { name: string; argumentChars: number };
  finishReason: string;
  usage: Usage | undefined;
  /** The repeated block, when the stream was stopped for repeating itself (B17). */
  repetition?: string;
}

/**
 * Parses an OpenAI-compatible `text/event-stream` body (`data: {...}\n\n` lines, terminated by
 * `data: [DONE]`) - llama-server's own streaming format. Tool calls arrive incrementally too,
 * each fragment keyed by `index`; `id`/`function.name` typically only appear on that index's
 * first fragment, and `function.arguments` arrives as string pieces to concatenate and parse only
 * once the stream ends (a partial JSON fragment mid-stream isn't valid JSON on its own).
 */
export async function parseSseStream(
  body: ReadableStream<Uint8Array>,
  onToken?: (delta: string, kind: 'think' | 'text') => void,
  onToolProgress?: (toolName: string, argumentChars: number) => void,
  onPrefillProgress?: (progress: PrefillProgress) => void,
  onCompletionId?: (id: string) => void,
  repetition?: RepetitionDetector,
  now: () => number = Date.now,
): Promise<ParsedStream> {
  let repeated: string | undefined;
  let idSeen = false;
  // When the first generated token arrived, for the rate fallback below.
  let firstTokenAt: number | undefined;
  let content = '';
  let reasoning = '';
  let finishReason = 'stop';
  let usage: ParsedStream['usage'];
  const toolCallsByIndex = new Map<number, { id: string; name: string; args: string }>();

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? ''; // keep a possibly-incomplete last line for the next read

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice('data:'.length).trim();
        if (payload === '[DONE]') continue;

        let chunk: StreamedOpenAIChunk;
        try {
          chunk = JSON.parse(payload) as StreamedOpenAIChunk;
        } catch {
          continue; // a malformed chunk shouldn't take down an otherwise-good stream
        }

        if (!idSeen && typeof chunk.id === 'string') {
          idSeen = true;
          onCompletionId?.(chunk.id);
        }
        const progress = chunk.prompt_progress;
        if (progress && typeof progress.total === 'number') {
          onPrefillProgress?.({ total: progress.total, cached: progress.cache ?? 0, processed: progress.processed ?? 0, timeMs: progress.time_ms ?? 0 });
        }
        if (chunk.usage) {
          const think = chunk.usage.completion_tokens_details?.reasoning_tokens;
          usage = {
            ...usage,
            inputTokens: chunk.usage.prompt_tokens,
            outputTokens: chunk.usage.completion_tokens,
            ...(typeof think === 'number' ? { thinkTokens: think } : {}),
          };
        }
        if (chunk.timings || chunk.usage?.prompt_tokens_details) {
          const extra = timingsToUsage(chunk.timings, chunk.usage?.prompt_tokens_details?.cached_tokens);
          if (Object.keys(extra).length > 0) usage = { inputTokens: 0, outputTokens: 0, ...usage, ...extra };
        }
        // Separate from the `usage` block above, and merged rather than assigned: the two arrive on
        // the same final chunk in practice, but nothing in the protocol guarantees that, and losing
        // token counts because a timings field moved would be a bad trade for a status-bar number.
        const perSecond = chunk.timings?.predicted_per_second;
        if (typeof perSecond === 'number' && perSecond > 0) {
          usage = { inputTokens: 0, outputTokens: 0, ...usage, tokensPerSecond: perSecond };
        }

        const choice = chunk.choices?.[0];
        if (!choice) continue;
        if (firstTokenAt === undefined && (choice.delta?.reasoning_content || choice.delta?.content || choice.delta?.tool_calls?.length)) firstTokenAt = now();
        if (choice.delta?.reasoning_content) {
          reasoning += choice.delta.reasoning_content;
          onToken?.(choice.delta.reasoning_content, 'think');
          repeated ??= repetition?.push(choice.delta.reasoning_content);
        }
        if (choice.delta?.content) {
          content += choice.delta.content;
          onToken?.(choice.delta.content, 'text');
          repeated ??= repetition?.push(choice.delta.content);
        }
        for (const call of choice.delta?.tool_calls ?? []) {
          const existing = toolCallsByIndex.get(call.index) ?? { id: '', name: '', args: '' };
          if (call.id) existing.id = call.id;
          if (call.function?.name) existing.name = call.function.name;
          if (call.function?.arguments) existing.args += call.function.arguments;
          toolCallsByIndex.set(call.index, existing);
          if (call.function?.arguments && existing.name) onToolProgress?.(existing.name, existing.args.length);
        }
        if (choice.finish_reason) finishReason = choice.finish_reason;
        // One read can carry many lines; nothing after the loop was seen is kept.
        if (repeated) break;
      }
      // Chanting (B17): stop reading - cancelling the body closes the connection, and
      // llama-server stops generating for a client that has gone.
      if (repeated) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }

  // Hosted endpoints (Copilot, Bedrock, OpenAI, OpenRouter) send no `timings`, so the footer's rate
  // stayed at 0. Measured here instead, like anthropic.ts does: output tokens over the time from the
  // first generated token to the end, which leaves prefill out the way llama.cpp's figure does. Not
  // for a reply that arrived in one burst (under 200 ms), where the figure would be noise.
  if (usage && usage.tokensPerSecond === undefined && usage.outputTokens > 0 && firstTokenAt !== undefined) {
    const elapsedMs = now() - firstTokenAt;
    if (elapsedMs >= 200) usage = { ...usage, tokensPerSecond: (usage.outputTokens * 1000) / elapsedMs };
  }

  // Real bug found via direct reproduction (2026-10-03, a --parallel 1 run at only 16% context
  // use): a tool call whose arguments got cut off mid-JSON by the max_tokens cap - e.g. a
  // write_file with a large `content` - used to throw straight out of here ("Unterminated string
  // in JSON at position 27918"), surfacing as a raw "Unexpected error" that killed the whole turn.
  // A truncated tool call is a NORMAL consequence of hitting the output cap, not a crash: drop the
  // unparseable call and let the caller's existing max_tokens handling (loop.ts auto-continues on
  // a `max_tokens` stopReason) retry the round, exactly as it would for any other cut-off response.
  const toolCalls: ToolCall[] = [];
  let truncatedToolCall: ParsedStream['truncatedToolCall'];
  for (const [, call] of [...toolCallsByIndex.entries()].sort(([a], [b]) => a - b)) {
    let input: Record<string, unknown> | undefined;
    try {
      const parsed = JSON.parse(call.args || '{}') as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) input = parsed as Record<string, unknown>;
    } catch {
      // Raw newlines in a string, a trailing comma: repaired when that is all it is (B3).
      input = repairJson(call.args);
    }
    if (!input) {
      // Cut off by the output limit - see above. Remembered, so the loop can tell the model.
      if (finishReason === 'length') {
        truncatedToolCall = { name: call.name || 'tool', argumentChars: call.args.length };
        continue;
      }
      // Complete but unusable: kept as a call that will not run, so the model hears why (B3) -
      // these used to be dropped without a word.
      toolCalls.push({ id: call.id, name: call.name, input: {}, argumentError: `${jsonError(call.args)}; they began: ${call.args.slice(0, 200)}` });
      continue;
    }
    toolCalls.push({ id: call.id, name: call.name, input });
  }

  // Reassembled into the same `<think>...</think>` convention `splitThinkBlock()` already expects
  // from every other provider - the rest of the pipeline (AgentLoop, ContextEntry) needs no
  // changes to handle a model whose reasoning arrives via this separate API field instead of
  // inline tags in `content`.
  return {
    content: reasoning ? `<think>${reasoning}</think>${content}` : content,
    toolCalls,
    ...(truncatedToolCall && finishReason === 'length' ? { truncatedToolCall } : {}),
    finishReason,
    usage,
    ...(repeated ? { repetition: repeated } : {}),
  };
}
