/**
 * Talking to the model server.
 *
 * Two shapes, and the channel picks between them:
 *
 *   `chat`  — `/v1/chat/completions`. The server applies the chat template and
 *             runs the fork's tool and reasoning parsers. The default, because
 *             the fork's repair ladder is better placed than ours: it sees the
 *             raw token stream.
 *
 *   `raw`   — `/v1/completions`. The harness owns templating. Used by the
 *             `object` and `raw` channels, whose transcripts are not native
 *             tool calls and would be mistranslated by a server that assumed
 *             they were.
 *
 * Actions are parsed **from the whole body** on purpose. A `<tool_call>`
 * whose closer never arrives — a length-capped response — can be reasoned
 * about when you have the whole body and cannot be mid-stream, because the
 * repairs are not append-only and acting on a fragment early would contradict
 * the repaired result. So the wire may stream — and does, when the caller
 * asks to see the text as it arrives — but the response handed back is the
 * assembled whole, the same object the non-streaming path returns.
 *
 * Failure is a first-class shape here rather than an exception that escapes.
 * A hosted endpoint rate-limits, a gateway times out, a local engine falls
 * over — and the difference between "connection refused", "429 slow down" and
 * "400 bad request" is the difference between waiting, waiting longer, and
 * stopping.
 */

import {
  getChannel,
  THINK_CLOSE,
  THINK_OPEN,
  pyJson,
  repairContext,
  splitThinking,
  toolCallParts,
  type CompletionRequest,
  type CompletionResponse,
  type Message,
  type ReportedCost,
  type StreamDelta,
  type ToolCall,
} from "@motifcode/protocol";
import { isInfronEndpoint, isOpenRouterTransportEndpoint, normalizeEndpoint, providerForEndpoint, PROVIDERS } from "./config.js";

export type { CompletionRequest, CompletionResponse };

export interface Transport {
  readonly endpoint: string;
  readonly model: string;
  complete(req: CompletionRequest): Promise<CompletionResponse>;
}

export interface HttpTransportOptions {
  endpoint: string;
  model: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  /** Abandon a request whose response, body included, is not in by then. */
  requestTimeoutMs?: number;
  /**
   * Abandon a streamed response that has sent no bytes for this long.
   *
   * Streams only, and on top of the deadline rather than instead of it. At 30
   * minutes the deadline is a long wait on a server that sent its headers and
   * one reasoning delta and then went quiet, and a live stream sends something
   * every few tokens, so a gap is the earlier sign of a dead one. Default 10
   * minutes: the longest whole request in the campaign measured at
   * `relaxNodeHttpTimeouts` took 286.6 s (p99 254.2 s), and a gap between two
   * chunks is at most part of one request. Twice that leaves room for a slow
   * prefill before the first token.
   *
   * The non-streaming path gets no watchdog. The tool path is deliberately
   * non-streaming, its body arrives only once the whole completion is done,
   * and a server can rightly send nothing for 200-300 s before it does. There
   * the deadline is the only bound.
   */
  streamIdleTimeoutMs?: number;
}

/* ------------------------------------------------------------------ */

/**
 * Why a request failed, in the only terms the loop can act on.
 *
 * The old error had a `status` and inferred everything else, which meant a
 * `TypeError: fetch failed` — the shape a refused connection actually takes in
 * Node — never became a `TransportError` at all. It escaped as a plain
 * exception, skipped the retry path entirely, and ended the session. The most
 * common failure on the target hardware was the one failure the retry logic
 * could not see.
 */
export type TransportErrorKind =
  /** Socket-level: refused, reset, DNS, no route. Retryable. */
  | "network"
  /** No response within the request deadline. Retryable. */
  | "timeout"
  /** The server answered with a non-2xx status. Retryable for 5xx and 429. */
  | "http"
  /** A 2xx whose body was not a completion. Not retryable without a change. */
  | "protocol"
  /**
   * A 2xx stream the server cut off with an error of its own. Infron stops a
   * Motif-3 sample that keeps repeating itself (`repetition_detected`) this
   * way, mid-stream, then closes with an ordinary `stop`. Retryable: a new
   * sample of the same request usually gets through.
   */
  | "generation"
  /** The caller's signal fired. Never retried. */
  | "aborted";

export class TransportError extends Error {
  /**
   * Recognise a transport error without `instanceof`.
   *
   * Two copies of this module — a workspace package resolved twice, a bundled
   * build alongside a source one — give two distinct classes, and `instanceof`
   * quietly answers false for the other one's errors. The failure that produces
   * is the worst kind: a retryable server death reported as a protocol bug and
   * the session ended.
   */
  static is(err: unknown): err is TransportError {
    return (
      typeof err === "object" &&
      err !== null &&
      (err as { name?: string }).name === "TransportError" &&
      typeof (err as { kind?: unknown }).kind === "string"
    );
  }

  readonly kind: TransportErrorKind;
  readonly status?: number;
  readonly body?: string;
  readonly retryable: boolean;
  /**
   * How long the server asked us to wait before trying again.
   *
   * Set from `Retry-After` on a 429, and defaulted when the header is absent,
   * because a rate limit retried on the ordinary sub-second backoff is a rate
   * limit hit three more times. The loop waits at least this long.
   */
  readonly retryAfterMs?: number;
  /** The server's own error code, for a `generation` error. */
  readonly code?: string;

  constructor(
    message: string,
    opts: {
      kind: TransportErrorKind;
      status?: number;
      body?: string;
      retryable?: boolean;
      retryAfterMs?: number;
      code?: string;
      cause?: unknown;
    },
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "TransportError";
    this.kind = opts.kind;
    if (opts.status !== undefined) this.status = opts.status;
    if (opts.body !== undefined) this.body = opts.body;
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    if (opts.code !== undefined) this.code = opts.code;
    this.retryable = opts.retryable ?? defaultRetryable(opts.kind, opts.status);
  }
}

function defaultRetryable(kind: TransportErrorKind, status?: number): boolean {
  switch (kind) {
    case "network":
    case "timeout":
    case "generation":
      return true;
    case "http":
      // 5xx is the engine or the gateway falling over. 429 is the endpoint
      // asking for time, and it says how much. Any other 4xx is the request
      // being wrong — a rejected key, an unknown field — and resending it
      // unchanged will be wrong again.
      return status !== undefined && (status >= 500 || status === 429);
    case "protocol":
    case "aborted":
      return false;
  }
}

/** Recognise the shapes Node uses for a socket that never connected. */
function isNetworkFailure(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { name?: string; code?: string; message?: string; cause?: unknown };
  if (e.name === "TypeError") return true;
  const code = e.code ?? (e.cause as { code?: string } | undefined)?.code;
  if (typeof code === "string") {
    return /^(ECONNREFUSED|ECONNRESET|EPIPE|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|UND_ERR)/.test(code);
  }
  return /fetch failed|socket hang up|network/i.test(e.message ?? "");
}

/** Longest a `Retry-After` is honoured for; past this, something else is wrong. */
const MAX_RETRY_AFTER_MS = 120_000;
/** What a 429 without a `Retry-After` is worth waiting. */
const DEFAULT_RETRY_AFTER_MS = 5_000;

/**
 * `Retry-After`, in milliseconds.
 *
 * Either a delay in seconds or an HTTP date; both are in the standard and both
 * are seen in practice. A value that does not parse is treated as absent
 * rather than as zero — zero would mean "retry immediately", which is the one
 * reading a rate limit never intends.
 */
export function parseRetryAfter(header: string | null | undefined, now = Date.now()): number | undefined {
  if (header === null || header === undefined) return undefined;
  const text = header.trim();
  if (text === "") return undefined;
  if (/^\d+$/.test(text)) return Math.min(MAX_RETRY_AFTER_MS, Number(text) * 1000);
  const date = Date.parse(text);
  if (Number.isNaN(date)) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, date - now));
}

function isAbort(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    ((err as { name?: string }).name === "AbortError" ||
      (err as { code?: string }).code === "ABORT_ERR")
  );
}

/* ------------------------------------------------------------------ */

interface WireToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string | Record<string, unknown> };
}

interface ChoiceReasoning {
  // Some text-completion providers put the split reasoning beside choice.text.
  reasoning?: string | null;
  reasoning_content?: string | null;
}

function textCompletionReasoning(choice: ChoiceReasoning): string | undefined {
  // An empty placeholder does not establish that text is the final answer.
  // Keep the template's inline </think> boundary for unsplit completions.
  for (const part of [choice.reasoning, choice.reasoning_content]) {
    if (typeof part === "string" && part.length > 0) return part;
  }
  return undefined;
}

interface ChatChoice extends ChoiceReasoning {
  message?: {
    content?: string | null;
    reasoning_content?: string | null;
    reasoning?: string | null;
    tool_calls?: WireToolCall[] | null;
  };
  text?: string;
  finish_reason?: string;
}

/**
 * Convert history to the OpenAI wire shape.
 *
 * `tool_calls[].function.arguments` is a **string** on the wire, and servers
 * enforce it — Ollama rejects an object outright, and vLLM's schema expects the
 * same. Sending an object fails the request on the turn *after* the first tool
 * call, which is late enough to look like a model problem rather than ours.
 *
 * Encoding here rather than in the session also buys byte control. The Motif
 * template inserts a string argument verbatim, so what we serialise is exactly
 * what lands in the prompt — no dependence on the server's JSON separators.
 * `pyJson` is used so this path and our own template renderer agree byte for
 * byte.
 */
function toWireMessages(messages: Message[]): unknown[] {
  return messages.map((m) => {
    if (m.role !== "assistant" || !m.tool_calls || m.tool_calls.length === 0) return m;
    return {
      ...m,
      tool_calls: m.tool_calls.map((tc, i) => {
        const { name, args } = toolCallParts(tc);
        return {
          id: tc.id ?? `call_${i}`,
          type: "function" as const,
          function: {
            name,
            arguments: typeof args === "string" ? args : pyJson(args ?? {}),
          },
        };
      }),
    };
  });
}

/** Older sessions can end a native done/hand-back turn without recording tool messages. */
function openRouterHistory(messages: Message[]): Message[] {
  const history: Message[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    history.push(message);
    if (message.role !== "assistant" || !message.tool_calls?.length) continue;

    const calls = message.tool_calls;
    const ids = calls.map(c => c.id);
    const knownIds = new Set(ids);
    const observed = new Set<string>();
    let valid = ids.every(id => typeof id === "string" && id !== "") && knownIds.size === calls.length;
    while (messages[i + 1]?.role === "tool") {
      const observation = messages[++i]!;
      history.push(observation);
      const id = observation.tool_call_id;
      if (!id || !knownIds.has(id) || observed.has(id)) valid = false;
      else observed.add(id);
    }

    // Only close a historical batch with a following turn. A tool currently
    // in flight must be reconciled by the journal before it can become history.
    const following = messages[i + 1];
    if (!valid || !following) continue;
    const missing = calls.filter(c => !observed.has(c.id!));
    const refused = following.role === "user" && typeof following.content === "string" &&
      following.content.startsWith("None of the actions in that turn were run. The harness refuses a turn as a whole");
    if (!refused && missing.some(c => toolCallParts(c).name !== "done")) continue;
    for (const call of missing) {
      history.push({ role: "tool", tool_call_id: call.id!, content: "No tool result was recorded in this saved conversation." });
    }
  }
  return history;
}

/** Normalise the several shapes servers use for an extracted tool call. */
function normaliseToolCalls(raw: WireToolCall[] | null | undefined, openRouter: boolean): ToolCall[] | undefined {
  if (openRouter && raw != null && !Array.isArray(raw)) {
    throw new TransportError("tool_calls was not an array", { kind: "protocol", retryable: true });
  }
  if (!raw || raw.length === 0) return undefined;
  const out: ToolCall[] = [];
  for (const tc of raw) {
    const name = openRouter ? tc?.function?.name : tc.function?.name;
    if (openRouter && (typeof name !== "string" || name.trim() === "")) {
      throw new TransportError("tool call has no function name; incomplete batch", { kind: "protocol", retryable: true });
    }
    if (!name) continue;
    const args = tc.function?.arguments;
    out.push({
      ...(tc.id !== undefined ? { id: tc.id } : {}),
      type: "function",
      // Arguments arrive as a JSON string from most servers and as an object
      // from a few. Keep whichever came; the parser downstream handles both,
      // and re-encoding an object would change key order for no reason.
      function: { name, ...(args !== undefined ? { arguments: args } : {}) },
    });
  }
  return out.length > 0 ? out : undefined;
}

/** Build the exact JSON body a request becomes. Shared with the recorder. */
export function requestBody(req: CompletionRequest, model: string): Record<string, unknown> {
  const streaming = req.onDelta !== undefined;
  const body: Record<string, unknown> = {
    model,
    // Motif's own evaluations run here. Near-greedy settings, which most coding
    // harnesses default to, are not this model's published regime.
    temperature: req.temperature ?? 1.0,
    top_p: req.topP ?? 0.95,
    stream: streaming,
    // The token counts arrive in the final chunk only when asked for.
    ...(streaming ? { stream_options: { include_usage: true } } : {}),
  };
  if (req.maxTokens !== undefined) body["max_tokens"] = req.maxTokens;
  if (req.seed !== undefined) body["seed"] = req.seed;
  if (req.stop) body["stop"] = req.stop;
  if (req.repetitionPenalty !== undefined) body["repetition_penalty"] = req.repetitionPenalty;

  if (req.raw) {
    if (req.prompt === undefined) throw new Error("raw completion requires a prompt");
    body["prompt"] = req.prompt;
  } else {
    body["messages"] = toWireMessages(req.messages);
    // Registered even on channels that never call them: the chat template drops
    // intermediate reasoning when this array is empty.
    body["tools"] = req.tools;
  }
  return body;
}

export function requestUrl(req: CompletionRequest, endpoint: string): string {
  return req.raw ? `${endpoint}/v1/completions` : `${endpoint}/v1/chat/completions`;
}

export class HttpTransport implements Transport {
  readonly endpoint: string;
  readonly model: string;
  private readonly infronAccounting: boolean;
  private readonly openRouter: boolean;
  private readonly apiKey?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly streamIdleTimeoutMs: number;

  constructor(opts: HttpTransportOptions) {
    this.endpoint = normalizeEndpoint(opts.endpoint);
    this.infronAccounting = isInfronEndpoint(opts.endpoint);
    this.openRouter = isOpenRouterTransportEndpoint(this.endpoint);
    this.model = opts.model;
    this.apiKey = opts.apiKey;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 30 * 60_000;
    this.streamIdleTimeoutMs = opts.streamIdleTimeoutMs ?? 10 * 60_000;
  }

  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    const started = Date.now();
    const url = requestUrl(req, this.endpoint);
    const body = requestBody(this.openRouter && !req.raw
      ? { ...req, messages: openRouterHistory(req.messages) } : req, this.model);
    if (this.infronAccounting) body["usage"] = { include: true };

    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) headers["authorization"] = `Bearer ${this.apiKey}`;

    // The caller's signal and our deadline, combined. A long agentic turn can
    // legitimately take minutes, so the deadline is generous — but unbounded
    // waiting on a wedged engine is how a session stops without ever failing.
    //
    // The deadline covers the body too, so it is cleared only once the body is
    // in. It used to be cleared as soon as `fetch` resolved, which is when the
    // headers arrive, and `relaxNodeHttpTimeouts` turns off undici's own body
    // timeout: a server that sent its headers, or one SSE chunk, and then went
    // quiet held the request pending forever. No error meant no retry either.
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.requestTimeoutMs);
    // Armed only while a stream is read; see `streamIdleTimeoutMs`.
    const idle = new AbortController();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const touch = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => idle.abort(), this.streamIdleTimeoutMs);
    };
    const signals = [req.signal, timeout.signal, idle.signal].filter((s): s is AbortSignal => s !== undefined);

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
      });
    } catch (err) {
      clearTimeout(timer);
      if (req.signal?.aborted) {
        throw new TransportError("request aborted", { kind: "aborted", cause: err });
      }
      if (timeout.signal.aborted) {
        throw new TransportError(`no response within ${this.requestTimeoutMs}ms`, {
          kind: "timeout",
          cause: err,
        });
      }
      if (isAbort(err)) {
        throw new TransportError("request aborted", { kind: "aborted", cause: err });
      }
      if (isNetworkFailure(err)) {
        // The common case on a local single-GPU server, and the one that used
        // to escape as a bare TypeError.
        throw new TransportError(`cannot reach ${url}: ${describe(err)}`, {
          kind: "network",
          cause: err,
        });
      }
      throw new TransportError(`request to ${url} failed: ${describe(err)}`, {
        kind: "network",
        cause: err,
      });
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      clearTimeout(timer);
      // Include the body. A bare "400 Bad Request" tells nobody anything, and
      // the server almost always says exactly which field it rejected.
      const detail = text.trim().slice(0, 400);
      let message = detail ? `${res.status} ${res.statusText} — ${detail}` : `${res.status} ${res.statusText}`;
      if (res.status === 401 || res.status === 403) {
        // The one failure whose fix is never on the server. Say which side of
        // it the user is on: no key at all, or a key the endpoint refused.
        const keyEnv = this.openRouter ? PROVIDERS.openrouter.apiKeyEnv
          : providerForEndpoint(this.endpoint) === "morphfactory" ? PROVIDERS.morphfactory.apiKeyEnv : PROVIDERS.infron.apiKeyEnv;
        message += this.apiKey
          ? ` (the endpoint rejected the API key that was sent; check ${keyEnv})`
          : ` (no API key was sent; set ${keyEnv} in the environment or in .env)`;
      }
      const retryAfterMs =
        res.status === 429
          ? (parseRetryAfter(res.headers.get("retry-after")) ?? DEFAULT_RETRY_AFTER_MS)
          : undefined;
      throw new TransportError(message, {
        kind: "http",
        status: res.status,
        body: text,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
    }

    let json: {
      choices?: ChatChoice[];
      cost?: unknown;
      cost_details?: unknown;
      usage?: Record<string, unknown> & { prompt_tokens_details?: { cached_tokens?: number } };
    };
    // A server — or a proxy in front of one — may answer a streaming request
    // with a plain JSON body. The content type says which arrived.
    const streamed = /text\/event-stream/i.test(res.headers.get("content-type") ?? "");
    // Which of our own signals cut the body short, if one did. The caller's
    // abort is checked first and stays `aborted`; ours are `timeout`, which
    // the loop retries.
    const expired = (err: unknown): TransportError | undefined => {
      if (req.signal?.aborted) return new TransportError("request aborted", { kind: "aborted", cause: err });
      if (timeout.signal.aborted) {
        return new TransportError(`response not complete within ${this.requestTimeoutMs}ms`, { kind: "timeout", cause: err });
      }
      if (idle.signal.aborted) {
        return new TransportError(`stream sent nothing for ${this.streamIdleTimeoutMs}ms`, { kind: "timeout", cause: err });
      }
      return undefined;
    };
    try {
      if (req.onDelta && streamed) {
        touch();
        try {
          json = await readStream(res, req, req.onDelta, this.openRouter, touch);
        } catch (err) {
          if (TransportError.is(err) && err.kind !== "aborted") throw err;
          const ours = expired(err);
          if (ours) throw ours;
          if (TransportError.is(err)) throw err;
          if (isAbort(err)) throw new TransportError("request aborted", { kind: "aborted", cause: err });
          throw new TransportError(`stream from ${url} failed: ${describe(err)}`, { kind: "network", cause: err });
        }
      } else {
        try {
          json = (await res.json()) as typeof json;
        } catch (err) {
          throw expired(err) ?? new TransportError("server returned a 2xx that was not JSON", {
            kind: "protocol",
            cause: err,
          });
        }
      }
    } finally {
      clearTimeout(timer);
      clearTimeout(idleTimer);
    }
    if (!Array.isArray(json.choices) || json.choices.length === 0) {
      // Reaching into `undefined` here used to produce an empty completion,
      // which the loop reads as a model that said nothing rather than as a
      // server that answered wrongly.
      throw new TransportError("server response has no choices", {
        kind: "protocol",
        body: JSON.stringify(json).slice(0, 400),
      });
    }

    const choice = json.choices[0]!;
    const content = choice.message?.content ?? choice.text ?? "";
    if (typeof content !== "string") {
      throw new TransportError("choice content was not a string", { kind: "protocol" });
    }
    const reasoning = choice.message?.reasoning_content ?? choice.message?.reasoning ??
      (this.openRouter && req.raw ? textCompletionReasoning(choice) : undefined);
    if (req.onDelta && !streamed) {
      // Whole, and late, but the same shape the watcher expects.
      req.onDelta({
        ...(typeof reasoning === "string" && reasoning !== "" ? { reasoning } : {}),
        ...(content !== "" ? { content } : {}),
      });
    }
    const toolCalls = normaliseToolCalls(choice.message?.tool_calls, this.openRouter);
    // The hosted endpoint reports how much of the prompt it served from its
    // prefix cache. That is the first direct measurement this harness has had
    // of the thing its frozen tool order exists to protect, so it is kept.
    const cached = json.usage?.prompt_tokens_details?.cached_tokens;
    const cost = this.infronAccounting ? parseCost(json) : undefined;
    return {
      content,
      ...(reasoning !== undefined && reasoning !== null ? { reasoningContent: reasoning } : {}),
      ...(toolCalls ? { toolCalls } : {}),
      rawText: content,
      finishReason: choice.finish_reason,
      usage: {
        promptTokens: numberOr(json.usage?.["prompt_tokens"]),
        completionTokens: numberOr(json.usage?.["completion_tokens"]),
        ...(typeof cached === "number" ? { cachedTokens: cached } : {}),
        ...(cost ? { reportedCost: { provider: "infron" as const, unit: "credits" as const, ...cost } } : {}),
      },
      ms: Date.now() - started,
    };
  }
}

function numberOr(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined;
}

// Infron documents these top-level fields. Do not keep arbitrary metadata
// (including strings) from a provider response in journals or usage displays.
const COST_DETAIL_KEYS = [
  "audio_cost", "cache_prompt_cost", "cache_write_cost", "generation_cost",
  "image_cost", "input_prompt_cost", "output_prompt_cost", "tools_cost", "video_cost",
] as const;

function parseCost(raw: { cost?: unknown; cost_details?: unknown }): Pick<ReportedCost, "amount" | "details"> | undefined {
  if (typeof raw.cost !== "number" || !Number.isFinite(raw.cost) || raw.cost < 0) return undefined;
  const details: Record<string, number> = {};
  if (typeof raw.cost_details === "object" && raw.cost_details !== null && !Array.isArray(raw.cost_details)) {
    for (const key of COST_DETAIL_KEYS) {
      const value = (raw.cost_details as Record<string, unknown>)[key];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) details[key] = value;
    }
  }
  return { amount: raw.cost, ...(Object.keys(details).length > 0 ? { details } : {}) };
}

interface StreamChunk {
  /** Set when the server stops the generation itself, e.g. `{"code": "repetition_detected"}`. */
  error?: { code?: unknown; message?: unknown } | null;
  cost?: unknown;
  cost_details?: unknown;
  choices?: (ChoiceReasoning & {
    delta?: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      tool_calls?: { index?: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }[];
    };
    text?: string;
    finish_reason?: string | null;
  })[];
  usage?: Record<string, unknown> | null;
}

/**
 * Assemble a streamed response into the shape the non-streaming path returns.
 *
 * Server-sent events, one `data:` line per chunk, `[DONE]` at the end. Each
 * delta's text is handed to `onDelta` as it arrives and appended to the
 * whole; tool calls arrive in pieces keyed by index and are joined by index.
 * Usage is taken from whichever chunk carries it last — with
 * `include_usage`, that is the final one.
 */
async function readStream(
  res: Response,
  req: CompletionRequest,
  onDelta: (d: StreamDelta) => void,
  openRouter: boolean,
  /** Called whenever bytes arrive; resets the idle watchdog. */
  onRead: () => void = () => {},
): Promise<{ choices?: ChatChoice[]; cost?: number; cost_details?: Record<string, number>; usage?: Record<string, unknown> & { prompt_tokens_details?: { cached_tokens?: number } } }> {
  if (!res.body) throw new TransportError("server sent no body to stream", { kind: "protocol" });
  const raw = openRouter && req.raw === true;
  const reader = res.body.getReader();
  let content = "";
  let reasoning = "";
  let sawReasoning = false;
  let finish: string | undefined;
  let usage: Record<string, unknown> | undefined;
  let cost: Pick<ReportedCost, "amount" | "details"> | undefined;
  let stopped: { code: string; message: string } | undefined;
  const calls = new Map<number, { id?: string; name: string; arguments: string }>();

  const handleEvent = (payload: string): boolean => {
    if (payload === "[DONE]") return true;
    if (payload === "") return false;
    let chunk: StreamChunk;
    try {
      chunk = JSON.parse(payload) as StreamChunk;
    } catch {
      if (!openRouter) return false;
      // Losing even one delta can leave valid JSON with different tool arguments.
      throw new TransportError("invalid JSON in completion stream", { kind: "network" });
    }
    if (!openRouter && (typeof chunk !== "object" || chunk === null)) return false;
    if (openRouter && (typeof chunk !== "object" || chunk === null || Array.isArray(chunk) ||
        (chunk.choices !== undefined && !Array.isArray(chunk.choices)))) {
      throw new TransportError("invalid completion stream event", { kind: "network" });
    }
    if (chunk.usage) usage = chunk.usage;
    // Accounting may arrive after finish_reason, in a chunk with no choices.
    // Each value is a request total: keep the last valid report, never sum it.
    cost = parseCost(chunk) ?? cost;
    // An error chunk has no choices and is followed by a normal-looking `stop`,
    // so ignoring it turns a cut-off sample into an empty but finished reply.
    if (chunk.error && typeof chunk.error === "object") {
      stopped = {
        code: typeof chunk.error.code === "string" ? chunk.error.code : "generation_error",
        message: typeof chunk.error.message === "string" ? chunk.error.message : "",
      };
      return true;
    }
    const choice = chunk.choices?.[0];
    if (!choice) return false;
    const think = choice.delta?.reasoning ?? choice.delta?.reasoning_content ??
      (raw ? textCompletionReasoning(choice) : undefined);
    const text = choice.delta?.content ?? choice.text;
    const toolDeltas = choice.delta?.tool_calls ?? [];
    if (openRouter && !Array.isArray(toolDeltas)) throw new TransportError("invalid tool calls in completion stream", { kind: "network" });
    const nextFinish = choice.finish_reason;
    if (openRouter && nextFinish != null && (typeof nextFinish !== "string" || !nextFinish.trim())) {
      throw new TransportError("invalid finish reason in completion stream", { kind: "network" });
    }
    // A finish reason seals this choice. Some servers then send accounting or
    // repeat the same finish with an empty delta; neither changes the action.
    if (openRouter && finish !== undefined) {
      if ((nextFinish != null && nextFinish !== finish) || text || think || toolDeltas.length) {
        throw new TransportError("completion stream changed an already finished choice", { kind: "network" });
      }
      return false;
    }
    if (nextFinish) finish = nextFinish;
    const delta: StreamDelta = {};
    if (typeof think === "string" && think !== "") {
      reasoning += think;
      sawReasoning = true;
      delta.reasoning = think;
    }
    if (typeof text === "string" && text !== "") {
      content += text;
      delta.content = text;
    }
    for (const tc of toolDeltas) {
      const index = tc.index ?? 0;
      const entry = calls.get(index) ?? { name: "", arguments: "" };
      if (tc.id) entry.id = tc.id;
      if (tc.function?.name) entry.name += tc.function.name;
      if (tc.function?.arguments) entry.arguments += tc.function.arguments;
      calls.set(index, entry);
      if (entry.name) delta.tool = entry.name;
    }
    if (delta.reasoning !== undefined || delta.content !== undefined || delta.tool !== undefined) onDelta(delta);
    return false;
  };

  let finished = false;
  if (openRouter) {
    finished = await readOpenRouterEvents(reader, req.signal, handleEvent, onRead);
  } else {
    await readLegacyEvents(reader, req.signal, handleEvent, onRead);
  }
  if (stopped) {
    if (!openRouter) await reader.cancel().catch(() => undefined);
    throw new TransportError(`the server stopped the generation: ${stopped.code}${stopped.message ? ` (${stopped.message})` : ""}`, {
      kind: "generation",
      code: stopped.code,
    });
  }

  if (openRouter && !finished && finish === undefined) {
    // Chat-compatible servers can close a prose reply at EOF. A raw channel
    // encodes actions in text, and even chat can carry a tagged or bare call.
    const inlineThinking = !sawReasoning && (content.includes(THINK_OPEN) || content.includes(THINK_CLOSE));
    const reply = inlineThinking ? splitThinking(content).content : content;
    const parsed = !raw && calls.size === 0 && reply.trim() && !/<\/?tool_call\b/.test(reply)
      ? getChannel("toolcall").parse(reply, repairContext(req.tools)) : undefined;
    if (!parsed || parsed.actions.length || parsed.unrecoverable.length || parsed.truncated) {
      throw new TransportError("stream ended without a finish reason or [DONE]", { kind: "network" });
    }
  }

  const toolCalls = [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, c]) => ({ ...(c.id ? { id: c.id } : {}), type: "function", function: { name: c.name, arguments: c.arguments } }));
  return {
    choices: [
      {
        message: {
          content,
          ...(sawReasoning ? { reasoning } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        ...(finish !== undefined ? { finish_reason: finish } : {}),
      },
    ],
    ...(cost ? { cost: cost.amount, ...(cost.details ? { cost_details: cost.details } : {}) } : {}),
    ...(usage ? { usage: usage as Record<string, unknown> & { prompt_tokens_details?: { cached_tokens?: number } } } : {}),
  };
}

/** Existing endpoints consume one JSON chunk per data line, even without a terminal marker. */
async function readLegacyEvents(
  reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal | undefined,
  handleEvent: (payload: string) => boolean,
  onRead: () => void,
): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  const handle = (line: string): boolean => line.startsWith("data:") && handleEvent(line.slice(5).trim());
  let finished = false;
  for (;;) {
    if (signal?.aborted) {
      await reader.cancel().catch(() => undefined);
      throw new TransportError("request aborted", { kind: "aborted" });
    }
    const { done, value } = await reader.read();
    if (done) break;
    onRead();
    buffer += decoder.decode(value, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      if (handle(line)) {
        finished = true;
        break;
      }
      nl = buffer.indexOf("\n");
    }
    if (finished) break;
  }
  if (!finished && buffer.trim() !== "") handle(buffer.trim());
}

async function readOpenRouterEvents(
  reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal | undefined,
  handleEvent: (payload: string) => boolean,
  onRead: () => void,
): Promise<boolean> {
  const decoder = new TextDecoder();
  // SSE dispatches an event at its blank line. Consecutive data fields form
  // a single payload, and even the CRLF between fields may span two chunks.
  let fields: string[] = [];
  const acceptLine = (line: string): boolean => {
    if (line === "") {
      const payload = fields.join("\n").trim();
      fields = [];
      return handleEvent(payload);
    }
    if (line === "data" || line.startsWith("data:")) fields.push(line.slice(5).replace(/^ /, ""));
    return false;
  };
  let partialLine = "";
  let endedWithCR = false;
  const consume = (text: string): boolean => {
    if (!text) return false;
    if (endedWithCR && text.startsWith("\n")) text = text.slice(1);
    endedWithCR = text.endsWith("\r");
    const lines = text.split(/\r\n|[\r\n]/);
    lines[0] = partialLine + lines[0];
    partialLine = lines.pop()!;
    return lines.some(acceptLine);
  };

  let finished = false;
  try {
    while (!finished) {
      if (signal?.aborted) throw new TransportError("request aborted", { kind: "aborted" });
      const { done, value } = await reader.read();
      if (done) {
        // Some compatible servers send the complete [DONE] marker without
        // its final newline.
        finished = consume(decoder.decode()) || acceptLine(partialLine) || acceptLine("");
        break;
      }
      onRead();
      finished = consume(decoder.decode(value, { stream: true }));
    }
    return finished;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function describe(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: { code?: string } }).cause;
    return cause?.code ? `${err.message} (${cause.code})` : err.message;
  }
  return String(err);
}

/* ------------------------------------------------------------------ */

export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  /** Injected for deterministic tests; defaults to `Math.random`. */
  random?: () => number;
}

/**
 * Exponential backoff with full jitter, interruptible by an abort.
 *
 * Jitter matters even for one client: a fixed schedule retried against a server
 * that restarts on a timer will keep landing in the same part of its startup,
 * and each attempt fails for the same reason as the last.
 */
export function backoffDelay(attempt: number, opts: BackoffOptions = {}): number {
  const base = opts.baseMs ?? 500;
  const max = opts.maxMs ?? 30_000;
  const random = opts.random ?? Math.random;
  const ceiling = Math.min(max, base * 2 ** Math.max(0, attempt - 1));
  return Math.round(random() * ceiling);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new TransportError("aborted during backoff", { kind: "aborted" }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new TransportError("aborted during backoff", { kind: "aborted" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Remove Node's own idle timeouts from `fetch`, so this module's deadline is
 * the only one.
 *
 * MEASURED 2026-08-20, Motif-3 served locally at roughly 2 tok/s: an ordinary
 * agent step — one reasoning block and one tool call — takes longer than five
 * minutes, and the session died with
 *
 *     fetch failed (UND_ERR_HEADERS_TIMEOUT)
 *
 * on three consecutive retries, each exactly five minutes apart. Nothing was
 * wrong with the server; it was still generating. Node's HTTP client gives up
 * waiting for response headers after 300 s by default, and the tool path is
 * deliberately non-streaming — see the note at the top of this file — so no
 * headers arrive until the whole completion is done. `requestTimeoutMs` is 30
 * minutes precisely because a long turn is expected, and it never got the
 * chance to apply.
 *
 * That default is a reasonable one for a hosted API answering in seconds. It is
 * the wrong one for a large model on a desk, and a harness that only works
 * against fast endpoints is not a local-first harness.
 *
 * There is no supported API for this: Node bundles undici but does not export
 * it. The global dispatcher is reachable through a well-known symbol, and its
 * constructor takes the options we need. Everything here is feature-detected
 * and failure is silent by design — if a future Node changes the shape, the
 * result is today's behaviour, which is the thing we are already handling.
 *
 * Process-global, so it belongs to whoever owns the process. The CLI calls it
 * at startup; a library embedding `HttpTransport` decides for itself.
 *
 * How close the default cuts it, measured over one polyglot campaign: 348
 * requests completed, median 35.1 s, p99 254.2 s, longest 286.6 s, none above
 * 290 s. Every one of those was a request that finished inside the 300 s
 * window by a margin of seconds, and the two that did not finish inside it
 * ended their rows in `transport_error`. Awaiting the result matters for the
 * same reason: this is a promise now, and firing it without awaiting puts the
 * first request in a race against the swap.
 */
export async function relaxNodeHttpTimeouts(): Promise<boolean> {
  const key = Symbol.for("undici.globalDispatcher.1");
  const holder = globalThis as unknown as Record<symbol, unknown>;
  try {
    if (holder[key] === undefined) {
      // Node exposes `fetch` as a wrapper that loads its bundled undici on the
      // first *call*, not on first access, and it is that module load which
      // installs the global dispatcher. So at startup — before any request has
      // gone out, which is precisely when this function wants to run — the
      // symbol holds nothing. The first version of this function read it,
      // found nothing, returned false and changed the process not at all;
      // silently, because the return value was discarded. The 300 s timeout
      // stayed in force and the failure this function exists to prevent came
      // back and cost two campaign rows. A `data:` URL is a real fetch that
      // opens no socket and resolves no name, so it forces the load for free.
      await fetch("data:text/plain,").catch(() => undefined);
    }
    const current = holder[key] as { constructor?: unknown } | undefined;
    const Ctor = current?.constructor as (new (o: unknown) => unknown) | undefined;
    if (typeof Ctor !== "function") return false;
    // 0 disables the timer in undici. Both matter: headersTimeout covers the
    // wait before the first byte, bodyTimeout the gaps after it.
    holder[key] = new Ctor({ headersTimeout: 0, bodyTimeout: 0 });
    return true;
  } catch {
    return false;
  }
}
