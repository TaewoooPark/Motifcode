/**
 * The agent loop.
 *
 * Ordinary in shape — ask, act, feed back — with departures that all trace to
 * something specific about Motif-3 or about the hardware it runs on:
 *
 *   1. A turn that produces no actions is not an answer. Finishing requires the
 *      `done` tool, because a dropped tool call and a final reply are otherwise
 *      indistinguishable, and that ambiguity is the documented way this model's
 *      sessions die quietly.
 *
 *   2. Nothing runs until the whole turn has been checked. Schema-invalid
 *      arguments, payloads recovered by inventing structure, and `done` mixed
 *      with other actions all refuse the turn as a batch rather than applying
 *      part of it.
 *
 *   3. Parse failures are budgeted. Crossing the budget can change the action
 *      channel, and a channel change is a real change: a different endpoint, a
 *      different request body, a different way of writing the transcript down.
 *
 *   4. `done` is proposed and then confirmed, so a hallucinated completion
 *      costs one turn instead of the task. Confirmation says the agent believes
 *      it is finished. It is not evidence that the work is correct — that comes
 *      from a grader outside this loop.
 *
 *   5. A dead or busy server is an expected event, not an exception. A hosted
 *      endpoint rate-limits and a local engine falls over, and the loop
 *      distinguishes "the socket refused" and "come back in ten seconds" from
 *      "the request was wrong".
 */

import {
  ToolValidator,
  callDigest,
  contentLeaksToolCall,
  formatErrors,
  getCodec,
  looksLikeLeakedToolCall,
  parseToolCalls,
  repairContext,
  splitThinking,
  type Action,
  type ChannelCodec,
  type ChannelId,
  type ChannelParse,
  type CompletionRequest,
  type Message,
  type SerializedCall,
  type Tool,
} from "@motifcode/protocol";
import { BreakageBudget, LoopGuard, nextChannel, type BudgetState } from "./budget.js";
import { buildCompactedHistory, summarizeTranscript } from "./compaction.js";
import {
  PROTOCOL_VERSION,
  isMutating,
  resumedMessages,
  type LoopCheckpoint,
  type RepoState,
} from "./checkpoint.js";
import type { EventSink, LoopEvent, SessionEndReason, ToolInvocation } from "./events.js";
import { isOpenRouterTransportEndpoint } from "./config.js";
import { Session } from "./session.js";
import { TransportError, backoffDelay, sleep, type Transport } from "./transport.js";

export interface ToolResult {
  ok: boolean;
  output: string;
  /** The producer already bounded this complete result (MCP envelope or skill instructions). */
  bounded?: boolean;
}

export interface Executor {
  /** Run one tool call. Never throws; failures come back as `ok: false`. */
  run(call: ToolInvocation, signal?: AbortSignal): Promise<ToolResult>;
}

/**
 * Whether the loop may change channel mid-session.
 *
 * `fixed` is the setting every benchmark uses. A channel change is a prefix
 * break and a different wire protocol, so a run that silently switched would be
 * two experiments reported as one.
 */
export type ChannelPolicy = "fixed" | "adaptive";

export interface LoopOptions {
  transport: Transport;
  tools: Tool[];
  /**
   * The system prompt for a given channel.
   *
   * A function rather than a string because the channel can change, and the
   * system turn has to change with it: after a downgrade the old prompt would
   * be instructing the model in a format the parser no longer reads.
   */
  system: (channel: ChannelId) => string;
  /**
   * The task this session exists to perform, verbatim.
   *
   * Required, and required to be non-blank. A session whose first request is
   * system-only asks the model to work on nothing, and every downstream
   * artifact — trajectory, benchmark row, profiling corpus — inherits that
   * emptiness while still looking like a real run.
   */
  userTask: string;
  /**
   * Turns that precede this task: the transcript of an earlier task in the
   * same conversation, without its system turn.
   *
   * How the interactive session continues. The system prompt and the tools
   * are the caller's, as for a fresh run; the history is what the model has
   * already seen and said, and the task becomes the next user turn after it.
   * Ignored when `resume` is set, which carries its own transcript.
   */
  history?: Message[];
  /** Append-only runtime data, after the task; never inserted in the system prefix. */
  context?: string;
  /** Complete runtime data re-appended when a restart drops earlier history. Defaults to `context`. */
  contextOnRestart?: string;
  executor: Executor;
  emit: EventSink;
  channel?: ChannelId;
  channelPolicy?: ChannelPolicy;
  maxTurns?: number;
  maxRepairs?: number;
  /**
   * Consecutive no-action turns before the task is abandoned.
   *
   * Four, because the measured distribution of these runs is bimodal: most are
   * one turn and recover, and the ones that reach three keep going to seven,
   * nine, eleven. Each of those turns is a full model request, so the guard is
   * worth more in wall clock than in score.
   */
  noActionLimit?: number;
  /**
   * Reminders a repetition gets before the loop guard ends the session.
   *
   * One by default: the first trip puts a harness turn in front of the model
   * that names the repeated call and its unchanged output, and only a repeat
   * after that ends the run as `loop_detected`. Zero is the guard as it was
   * before reminders, stopping on the first trip, for comparing against rows
   * measured under that rule; a benchmark that changed the rule silently
   * would be two experiments reported as one.
   */
  loopWarnings?: number;
  /** Retries for a server that died or rate-limited mid-session. */
  maxServerRetries?: number;
  /**
   * A reply is an answer.
   *
   * The interactive session's rule, and off for everything else. A turn with
   * no action and no broken action syntax ends the task as `done`, with the
   * prose as its summary — the way a chat turn ends when the model stops
   * calling tools. In a benchmark run the same turn is a lost turn and gets
   * handed back, because there nobody is present to read the reply and a
   * dropped tool call looks the same from the outside.
   */
  replyEnds?: boolean;
  /**
   * Optional, read-only check for arguments printed as prose in toolcall mode.
   * Return corrective feedback, never an action. At most one extra model turn
   * is requested per task, including across resume; normal gates still apply
   * to whatever the model returns. Repeated ambiguous output is not success.
   */
  replyRecovery?: (content: string) => string | undefined;
  /**
   * Challenge the first `done` and require a confirming second one.
   *
   * On by default: a hallucinated completion then costs one turn instead of
   * the task. The interactive session turns it off, since the person it is
   * talking to is the confirmation.
   */
  confirmDone?: boolean;
  /**
   * Compact the transcript once a request's prompt reaches `limitTokens`.
   *
   * Codex's approach: the model writes a handoff summary of the transcript,
   * and the summary replaces it — after the person's own messages, which are
   * kept verbatim. `userTurns` are those messages from earlier tasks in the
   * same conversation; the current task is added here. The compaction runs
   * before the next request rather than mid-turn, so a turn's tool calls and
   * their results are never split.
   */
  compaction?: { limitTokens: number; userTurns?: readonly string[] };
  /**
   * Show the response as it arrives, as `stream` events.
   *
   * The turn is still parsed from the whole response; the stream is what
   * the person watches while that arrives.
   */
  stream?: boolean;
  /** Output cap per model step. Sent on the wire, not merely assumed. */
  maxOutputTokens?: number;
  temperature?: number;
  topP?: number;
  seed?: number;
  signal?: AbortSignal;
  /** Injected for deterministic backoff in tests. */
  random?: () => number;
  /** Identifies this scope in the journal. Defaults to `root`. */
  scopeId?: string;
  /** Recorded in checkpoints so a resume can refuse a moved repository. */
  repo?: RepoState;
  /**
   * Continue an interrupted run instead of starting one.
   *
   * The caller is responsible for having checked compatibility and for having
   * refused a checkpoint with an uncertain in-flight mutating tool; see
   * `checkpoint.ts`.
   */
  resume?: LoopCheckpoint;
  /**
   * Called after every model response and around every tool call.
   *
   * Around, not after: the checkpoint written before a tool runs records the
   * intent, and the one after clears it. A crash between them is the only way
   * to know a command may have half-happened.
   */
  onCheckpoint?: (checkpoint: LoopCheckpoint) => void;
  /**
   * Lifecycle notifications for whatever runs hooks.
   *
   * `hooks` declared seven events and only two were ever called; `OnParseFail`
   * in particular was documented as the way a project collects its own corpus
   * of the failures it sees, and never fired. The loop knows when these happen
   * and nothing else does, so the notification has to originate here.
   */
  lifecycle?: (event: LifecycleEvent, context: LifecycleContext) => Promise<void>;
}

/** Points in a session that something outside the loop may want to observe. */
export type LifecycleEvent = "SessionStart" | "SessionEnd" | "OnParseFail" | "OnRepair";

export interface LifecycleContext {
  scopeId: string;
  turn: number;
  channel: ChannelId;
  detail?: string;
}

export interface ChannelTransition {
  turn: number;
  from: ChannelId;
  to: ChannelId;
  reason: string;
}

export interface LoopResult {
  reason: SessionEndReason;
  summary?: string;
  /**
   * The whole transcript as it stood when the loop ended, system turn first.
   *
   * What an interactive session hands back as `history` for the next task —
   * after `done`, and after an interruption too, since the work the model did
   * before being stopped is still the state of the conversation.
   */
  transcript: Message[];
  turns: number;
  budget: Readonly<BudgetState>;
  /** Where the session ended up. Use `initialChannel` to group runs. */
  channel: ChannelId;
  initialChannel: ChannelId;
  channelPolicy: ChannelPolicy;
  transitions: ChannelTransition[];
  transportErrors: number;
}

const MAX_TOOL_OUTPUT = 10_000;

/**
 * Keep the head and the tail, drop the middle.
 *
 * Following Terminus 2: the beginning of a long output says what happened and
 * the end says how it finished; the middle is usually the part nobody needs.
 */
export function clampOutput(text: string, maxBytes = MAX_TOOL_OUTPUT): string {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= maxBytes) return text;
  const half = Math.floor(maxBytes / 2);
  const buf = Buffer.from(text, "utf8");
  const head = buf.subarray(0, half).toString("utf8");
  const tail = buf.subarray(bytes - half).toString("utf8");
  const omitted = bytes - Buffer.byteLength(head) - Buffer.byteLength(tail);
  return `${head}\n… ${omitted} bytes omitted …\n${tail}`;
}

/** Thrown before any model request when the caller supplied no task. */
export class EmptyTaskError extends Error {
  constructor() {
    super("a session needs a non-empty task: the first user message cannot be blank");
    this.name = "EmptyTaskError";
  }
}

/**
 * Why a turn's actions were refused as a batch.
 *
 * All-or-nothing is the point. A turn that asks for three things and gets one
 * of them wrong has left the repository in a state neither the model nor the
 * harness can describe: two edits applied, one not, and a repair prompt that
 * cannot say which. Refusing the whole turn costs one round trip and keeps the
 * tree in a state the next prompt can talk about.
 */
export type RefusalKind =
  /** An argument did not satisfy the tool's registered schema. */
  | "invalid_arguments"
  /** The payload was recovered by inventing structure, so it may be partial. */
  | "incomplete_payload"
  /** The server stopped at the token cap; anything after that point is missing. */
  | "output_truncated"
  /** `done` arrived alongside other actions, which has no coherent reading. */
  | "mixed_done";

export interface Refusal {
  kind: RefusalKind;
  detail: string;
}

/** Whitespace-insensitive comparison, so a reflowed summary still matches. */
function normalizeSummary(s: string): string {
  return s.trim().replace(/\s+/g, " ");
}

/**
 * Call ids come from a per-scope sequence held in the checkpoint.
 *
 * A module-global counter meant two sessions in one process interleaved their
 * ids, and a resumed session restarted from 1 and collided with ids already in
 * its own transcript.
 */
export function resetIds(): void {
  // Retained so existing callers keep working; ids are per-scope now, so there
  // is no global state left to reset.
}

/**
 * Retries for a generation the server stopped itself (`repetition_detected`).
 * Replaying two requests Infron had cut off in a long session, a plain retry
 * reached a tool call in 3 samples of 4, `repetition_penalty` 1.05 in 4 of 4
 * and 1.1 in 3 of 4. Two retries at 1.05 leave a small chance of a third cut.
 */
const MAX_REGENERATIONS = 2;
const RETRY_REPETITION_PENALTY = 1.05;

export async function runLoop(opts: LoopOptions): Promise<LoopResult> {
  const {
    transport,
    tools,
    system,
    executor,
    emit,
    maxTurns = 100,
    maxRepairs = 2,
    noActionLimit = 4,
    loopWarnings = 1,
    maxServerRetries = 3,
    replyEnds = false,
    confirmDone = true,
    signal,
  } = opts;

  if (opts.userTask.trim() === "") throw new EmptyTaskError();

  const openRouter = isOpenRouterTransportEndpoint(transport.endpoint);
  const resume = opts.resume;
  const scopeId = opts.scopeId ?? resume?.scopeId ?? "root";
  const repo: RepoState = opts.repo ?? resume?.repo ?? { cwd: process.cwd() };
  const initialChannel: ChannelId = resume?.initialChannel ?? opts.channel ?? "toolcall";
  const channelPolicy: ChannelPolicy = opts.channelPolicy ?? "fixed";
  let channel: ChannelId = resume?.currentChannel ?? initialChannel;
  let codec: ChannelCodec = getCodec(channel);

  // `system -> user(task)`. The task keeps its own turn and its own bytes: the
  // exact string the caller passed is what the model reads. On resume the whole
  // transcript comes back instead — assistant turns, tool results, the lot.
  const session = new Session({
    system: system(channel),
    tools,
    initialMessages: [...(opts.history ?? []), { role: "user", content: opts.userTask }],
  });
  if (resume) session.restoreMessages(openRouter ? resumedMessages(resume) : resume.messages);
  if (opts.context) session.append({ role: "user", content: opts.context });
  const restartContext = opts.contextOnRestart ?? opts.context;
  const budget = resume ? BreakageBudget.restore(resume.breakage) : new BreakageBudget();
  const guard = resume ? LoopGuard.restore(resume.loopGuard) : new LoopGuard();
  const ctx = repairContext(tools);
  // One validator for every path that can produce a call. A second
  // implementation would be a second set of rules, and the gap between them is
  // where the bad call gets in.
  const validator = new ToolValidator(tools);

  const lifecycle = async (event: LifecycleEvent, detail?: string): Promise<void> => {
    if (!opts.lifecycle) return;
    await opts.lifecycle(event, {
      scopeId,
      turn,
      channel,
      ...(detail !== undefined ? { detail } : {}),
    });
  };

  const toolNames = tools.map((t) => ("function" in t && t.function ? t.function.name : ""));
  emit({
    type: "session_start",
    model: transport.model,
    endpoint: transport.endpoint,
    channel,
    tools: toolNames,
    toolsHash: hashTools(toolNames),
  });

  let turn = resume?.turn ?? 0;
  let repairsThisTask = resume?.repairsThisTask ?? 0;
  let replyRepairs = resume?.replyRepairs ?? 0;
  // Consecutive turns that produced nothing, and the last tool output, so the
  // instruction sent after one of them can point at something concrete instead
  // of repeating itself.
  let consecutiveNoAction = 0;
  let lastObservation = "";
  let pendingDone: string | null = resume?.pendingDone ?? null;
  let transportErrors = resume?.transportErrors ?? 0;
  let callSequence = resume?.nextCallSequence ?? 1;
  let seq = resume?.afterSeq ?? 0;
  const transitions: ChannelTransition[] = [];
  /** Prompt tokens of the request that crossed the compaction limit, until compacted. */
  let compactPending: number | null = null;

  void lifecycle("SessionStart");

  const nextId = (): string => `${scopeId}-c${callSequence++}`;

  /**
   * Write a checkpoint.
   *
   * `inFlight` is set before a tool runs and cleared after. A checkpoint that
   * still carries one is the record of a command whose outcome nobody knows.
   */
  const checkpoint = (inFlight?: LoopCheckpoint["inFlightTool"]): void => {
    if (!opts.onCheckpoint) return;
    seq++;
    opts.onCheckpoint({
      scopeId,
      afterSeq: seq,
      messages: session.messages.map((m) => ({ ...m })),
      turn,
      currentChannel: channel,
      initialChannel,
      breakage: budget.capture(),
      loopGuard: guard.capture(),
      repairsThisTask,
      replyRepairs,
      pendingDone,
      nextCallSequence: callSequence,
      transportErrors,
      repo,
      ...(inFlight ? { inFlightTool: inFlight } : {}),
    });
  };

  const finish = (reason: SessionEndReason, summary?: string): LoopResult => {
    // Fire and forget: a hook must not be able to prevent a session ending, and
    // awaiting one here would let a wedged script hold the process open.
    void lifecycle("SessionEnd", reason);
    emit({ type: "session_end", reason, summary });
    return {
      reason,
      summary,
      transcript: session.messages.map((m) => ({ ...m })),
      turns: turn,
      budget: budget.snapshot,
      channel,
      initialChannel,
      channelPolicy,
      transitions,
      transportErrors,
    };
  };

  const requestOptions = {
    ...(opts.maxOutputTokens !== undefined ? { maxTokens: opts.maxOutputTokens } : {}),
    ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
    ...(opts.topP !== undefined ? { topP: opts.topP } : {}),
    ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
    ...(signal ? { signal } : {}),
  };

  /**
   * Move to a new channel by starting a new session segment.
   *
   * Not by swapping a parser. The old transcript is written in a format the new
   * channel does not use, and dressing it up as the new one would show the model
   * a conversation it never had. Instead the segment restarts with the new
   * channel's system prompt and the original task, and says plainly that the
   * format changed. The filesystem is untouched, which is the state that
   * actually matters; only the conversation restarts.
   */
  const changeChannel = (to: ChannelId, reason: string): void => {
    transitions.push({ turn, from: channel, to, reason });
    emit({ type: "channel_downgrade", from: channel, to, reason });
    channel = to;
    codec = getCodec(to);
    session.restart(system(to), [
      {
        role: "user",
        content: [
          opts.userTask,
          "",
          "---",
          "",
          `Note: the action format changed to ${to} because ${reason}. Earlier turns of`,
          "this session used a different format and are not shown. Any files you already",
          "changed are still changed — check the working tree before redoing work.",
        ].join("\n"),
      },
    ]);
    if (restartContext) session.append({ role: "user", content: restartContext });
    budget.onChannelChange();
    guard.reset();
    pendingDone = null;
  };

  while (turn < maxTurns) {
    if (signal?.aborted) return finish("aborted");

    if (compactPending !== null && opts.compaction) {
      // Between turns, never inside one: the transcript being summarised is
      // whole, with every tool result in place.
      const before = compactPending;
      compactPending = null;
      try {
        const summary = await summarizeTranscript({
          transport,
          messages: session.messages,
          tools,
          ...(signal ? { signal } : {}),
        });
        const turns = [...(opts.compaction.userTurns ?? [])];
        if (turns[turns.length - 1] !== opts.userTask) turns.push(opts.userTask);
        session.restart(system(channel), buildCompactedHistory(turns, summary));
        if (restartContext) session.append({ role: "user", content: restartContext });
        emit({ type: "compaction", beforeTokens: before, summaryChars: summary.length, summary });
        checkpoint();
      } catch (err) {
        if (TransportError.is(err) && err.kind === "aborted") return finish("aborted");
        emit({
          type: "notice",
          level: "warn",
          text: `compaction failed: ${err instanceof Error ? err.message : String(err)}; continuing with the full transcript`,
        });
      }
    }

    turn++;
    emit({ type: "turn_start", turn });

    const request: CompletionRequest = {
      ...codec.buildRequest(session, tools, requestOptions),
      ...(opts.stream
        ? {
            onDelta: (d) =>
              emit({
                type: "stream",
                ...(d.reasoning !== undefined ? { reasoning: d.reasoning } : {}),
                ...(d.content !== undefined ? { content: d.content } : {}),
                ...(d.tool !== undefined ? { tool: d.tool } : {}),
              }),
          }
        : {}),
    };
    const { sharedChars, totalChars } = session.observePrefix(request.prompt ?? session.render());
    emit({ type: "prefix", sharedChars, totalChars });

    let response;
    let attempt = 0;
    let regenerations = 0;
    let current = request;
    for (;;) {
      try {
        response = await transport.complete(current);
        break;
      } catch (err) {
        // Only transport failures are handled here. An arbitrary exception out
        // of a transport is a bug in the harness or in a test double, and
        // reporting it as "the server died" hides it behind a plausible story.
        if (!TransportError.is(err)) throw err;
        const te = err;
        transportErrors++;
        if (te.kind === "aborted") return finish("aborted");
        if (te.kind === "generation") {
          // The server cut the sample off; on Infron that is Motif-3 caught in
          // a reasoning loop past ten thousand tokens. A fresh sample of the
          // same request usually gets through, so try again at once, with the
          // repetition penalty the router asks for on the retry only. The cut
          // attempt is dropped: feeding the loop back would only feed it.
          if (regenerations < MAX_REGENERATIONS) {
            regenerations++;
            current = { ...request, repetitionPenalty: RETRY_REPETITION_PENALTY };
            emit({
              type: "notice",
              level: "warn",
              text: `${te.message}; retry ${regenerations}/${MAX_REGENERATIONS} with repetition_penalty ${RETRY_REPETITION_PENALTY}`,
            });
            continue;
          }
          // Still cut off. End the turn with nothing in it rather than the
          // session: the no-action path below hands the turn back.
          emit({ type: "notice", level: "warn", text: `${te.message}; no reply after ${MAX_REGENERATIONS} retries` });
          response = { content: "", rawText: "", finishReason: "stop", ms: 0 };
          break;
        }
        if (!te.retryable || attempt >= maxServerRetries) {
          emit({ type: "notice", level: "error", text: `${te.kind}: ${te.message}` });
          return finish("transport_error");
        }
        attempt++;
        // The server's own ask outranks the backoff schedule: a 429 that said
        // ten seconds and was retried after half of one is a 429 again.
        const delay = Math.max(
          backoffDelay(attempt, opts.random ? { random: opts.random } : {}),
          te.retryAfterMs ?? 0,
        );
        emit({
          type: "notice",
          level: "warn",
          text: `${te.kind}: ${te.message}; retry ${attempt}/${maxServerRetries} in ${delay}ms. Session state is intact.`,
        });
        try {
          await sleep(delay, signal);
        } catch {
          return finish("aborted");
        }
      }
    }

    // The server's reasoning parser gives us `reasoning_content` directly; on
    // the raw path we split it ourselves. Either way it goes into history.
    const split =
      response.reasoningContent !== undefined
        ? { reasoning: response.reasoningContent, content: response.content }
        : splitThinking(response.rawText);

    if (split.reasoning) {
      emit({ type: "reasoning_delta", text: split.reasoning });
      emit({ type: "reasoning_end", chars: split.reasoning.length, ms: response.ms });
    }

    emit({
      type: "usage",
      contextTokens: session.usage().tokens,
      kvBytes: session.usage().kvBytes,
      promptTokens: response.usage?.promptTokens,
      completionTokens: response.usage?.completionTokens,
      ...(response.usage?.cachedTokens !== undefined ? { cachedTokens: response.usage.cachedTokens } : {}),
      ...(response.usage?.reportedCost ? { reportedCost: response.usage.reportedCost } : {}),
      requestMs: response.ms,
    });
    if (
      opts.compaction &&
      response.usage?.promptTokens !== undefined &&
      response.usage.promptTokens >= opts.compaction.limitTokens
    ) {
      compactPending = response.usage.promptTokens;
    }

    checkpoint();

    const parsed: ChannelParse = codec.parse({ ...response, content: split.content }, ctx);
    if (parsed.analysis || parsed.plan) {
      emit({ type: "plan", analysis: parsed.analysis, plan: parsed.plan });
    }
    if (parsed.content) emit({ type: "content_delta", text: parsed.content });

    for (const sample of parsed.unrecoverable) {
      emit({ type: "parse_failure", kind: "unrecoverable", sample: sample.slice(0, 200) });
      await lifecycle("OnParseFail", sample.slice(0, 2000));
    }
    if (parsed.truncated) emit({ type: "parse_failure", kind: "truncated", sample: "" });
    for (const sample of parsed.invalidArguments ?? []) {
      emit({ type: "parse_failure", kind: "rejected", sample: sample.slice(0, 200) });
    }

    /**
     * Record the model's turn and a harness reply, in this channel's format.
     *
     * `calls` are the turn's actions, with ids, when it had any. They go into
     * history even when nothing ran — a refused batch, a `done` proposal —
     * because the reply that follows refers to them, and on a server that
     * extracts tool calls the body alone no longer contains them.
     */
    const handBack = (text: string, calls?: readonly SerializedCall[]): void => {
      session.appendAll(codec.serializeAssistant(split.content, split.reasoning, parsed, calls));
      if (openRouter && channel === "toolcall" && calls) {
        for (const call of calls) {
          session.appendAll(codec.serializeObservation({
            callId: call.id, name: call.name, arguments: call.arguments,
            ok: false, output: "Handled by the harness without executing a tool. See the following instruction.",
          }));
        }
      }
      session.appendAll(codec.serializeHarnessTurn(text));
    };

    /** The turn's actions as calls, ids assigned in order. */
    const callsOf = (actions: readonly Action[]): SerializedCall[] =>
      actions.map((a) =>
        a.kind === "done"
          ? {
              id: nextId(),
              name: "done",
              arguments: { summary: a.summary, ...(a.confirm !== undefined ? { confirm: a.confirm } : {}) },
            }
          : { id: nextId(), name: a.name, arguments: a.arguments },
      );

    // No actions: either the model leaked broken syntax, or it answered in
    // prose. In a benchmark run both are non-terminal; in a conversation the
    // prose is the answer.
    if (parsed.actions.length === 0) {
      const leaked =
        parsed.unrecoverable.length > 0 ||
        parsed.truncated ||
        (parsed.invalidArguments?.length ?? 0) > 0 ||
        (channel === "toolcall" &&
          (looksLikeLeakedToolCall(parseToolCalls(split.content, ctx)) ||
            contentLeaksToolCall(split.content, ctx)));
      const recovery = channel === "toolcall" && !leaked && response.finishReason !== "length"
        ? opts.replyRecovery?.(split.content) : undefined;
      if (recovery !== undefined) {
        if (replyRepairs >= 1) {
          session.appendAll(codec.serializeAssistant(split.content, split.reasoning, parsed));
          checkpoint();
          const summary = "The model still returned tool arguments as prose after one recovery attempt. No call was dispatched from that response; check earlier tool results before trying again.";
          emit({ type: "notice", level: "warn", text: summary });
          return finish("no_action_limit", summary);
        }
        replyRepairs++;
        pendingDone = null;
        handBack(recovery);
        emit({ type: "repair", kind: "parse", reason: "unexecuted tool arguments", attempt: replyRepairs, max: 1 });
        await lifecycle("OnRepair", "unexecuted tool arguments");
        checkpoint();
        continue;
      }
      // A turn in which the server sent no text at all is not an answer:
      // nothing reached the person, and in practice it is the model stopping
      // mid-thought. Hand it back.
      if (replyEnds && !leaked && response.finishReason !== "length" && response.content.trim() !== "") {
        session.appendAll(codec.serializeAssistant(split.content, split.reasoning, parsed));
        checkpoint();
        const reply = split.content.trim();
        return finish("done", reply === "" ? undefined : reply);
      }
      if (leaked && parsed.unrecoverable.length === 0 && !parsed.truncated) {
        emit({ type: "parse_failure", kind: "leaked", sample: parsed.content.slice(0, 200) });
      }
      budget.recordFailure();
      pendingDone = null;

      const downgrade = channelPolicy === "adaptive" ? budget.downgradeReason() : null;
      const to = downgrade ? nextChannel(channel) : null;
      if (downgrade && to) {
        changeChannel(to, downgrade);
        emit({ type: "repair", kind: "parse", reason: "channel changed", attempt: 1, max: 1 });
        checkpoint();
        continue;
      }
      if (budget.exhausted) return finish("breakage_limit");

      consecutiveNoAction++;
      if (consecutiveNoAction >= noActionLimit) {
        // Every turn from here is another request against a model that has
        // stopped acting, and the row still ends with nothing. The longest run
        // observed before this guard existed was eleven turns, all of them
        // "Let me write the file directly:" and then silence.
        return finish("no_action_limit");
      }

      const nudge = repairPrompt(
        leaked
          ? "Your last turn did not produce a usable action. It looks like action syntax that failed to parse."
          : "Your last turn produced no action.",
        channel,
        consecutiveNoAction,
        lastObservation,
        !leaked,
      );
      if (consecutiveNoAction === 1) {
        handBack(nudge);
      } else {
        // Neither the failed turn nor another copy of the instruction goes
        // into history. The model has already been shown one example of a turn
        // that stopped early and told what to do about it; adding a second
        // makes a pattern, and it imitates the pattern. Replacing the
        // instruction in place keeps the history the same length however many
        // times this fires.
        session.dropLast(1);
        session.appendAll(codec.serializeHarnessTurn(nudge));
      }
      emit({
        type: "repair",
        kind: "parse",
        reason: leaked ? "unparsed action" : "no action",
        attempt: consecutiveNoAction,
        max: noActionLimit,
      });
      await lifecycle("OnRepair", leaked ? "unparsed action" : "no action");
      checkpoint();
      continue;
    }

    // ---- the action gate -------------------------------------------------
    const refusals: Refusal[] = [];
    if (openRouter && channel === "toolcall" &&
        (parsed.truncated || parsed.unrecoverable.length > 0 || (parsed.invalidArguments?.length ?? 0) > 0)) {
      // A parser may recover some siblings while reporting another as broken.
      // Repeating such a batch after executing its valid prefix can repeat edits.
      refusals.push({ kind: "incomplete_payload", detail: "part of the action batch could not be decoded; resend the entire batch" });
    }

    // A response that hit the token cap is missing its tail by definition. The
    // bracket balancer will still produce valid JSON from what arrived, and a
    // command cut off mid-word balances exactly as cleanly as a whole one.
    if (response.finishReason === "length") {
      refusals.push({
        kind: "output_truncated",
        detail: "the response stopped at the output token cap, so the last action is incomplete",
      });
    }

    for (const a of parsed.actions) {
      if (a.repair && !a.repair.complete) {
        refusals.push({
          kind: "incomplete_payload",
          detail: `a ${a.kind === "done" ? "done" : a.name} action was only recoverable by inventing structure`,
        });
      }
    }

    const doneActions = parsed.actions.filter(
      (a): a is Extract<Action, { kind: "done" }> => a.kind === "done",
    );
    const toolActions = parsed.actions.filter(
      (a): a is Extract<Action, { kind: "tool" }> => a.kind === "tool",
    );
    if (doneActions.length > 0 && toolActions.length > 0) {
      refusals.push({
        kind: "mixed_done",
        detail: "`done` arrived in the same turn as other actions; finish or keep working, not both",
      });
    }

    for (const a of parsed.actions) {
      const name = a.kind === "done" ? "done" : a.name;
      const args =
        a.kind === "done"
          ? { summary: a.summary, ...(a.confirm !== undefined ? { confirm: a.confirm } : {}) }
          : a.arguments;
      const check = validator.validate(name, args);
      if (!check.ok) {
        refusals.push({ kind: "invalid_arguments", detail: `${name}: ${formatErrors(check.errors)}` });
      }
    }

    if (refusals.length > 0) {
      // A turn whose actions cannot be run is a lost turn, exactly like one that
      // did not parse — so it counts against the same budget. Anything else
      // would let a model that emits well-formed nonsense run forever.
      budget.recordFailure();
      pendingDone = null;
      for (const r of refusals) {
        emit({ type: "parse_failure", kind: "rejected", sample: `${r.kind}: ${r.detail}`.slice(0, 200) });
      }
      if (budget.exhausted) return finish("breakage_limit");
      handBack(refusalPrompt(refusals, channel), callsOf(parsed.actions));
      emit({ type: "repair", kind: "refusal", reason: refusals[0]!.kind, attempt: 1, max: 1 });
      await lifecycle("OnRepair", refusals[0]!.detail);
      checkpoint();
      continue;
    }

    const repaired = parsed.actions.some((a) => a.kind === "tool" && a.repaired);
    budget.recordSuccess(repaired);
    consecutiveNoAction = 0;

    // Completion, in two steps.
    //
    // The first `done` is a proposal, never an ending — not even with
    // `confirm: true`, because a model that emits the confirmation flag on its
    // own first attempt has not been challenged. The second must carry
    // `confirm: true` *and* repeat the proposed summary; anything else means
    // the model answered a different question than the one it was asked.
    const doneAction = doneActions[0];
    if (doneAction) {
      const doneCalls = callsOf([doneAction]);
      const accept = (): LoopResult => {
        session.appendAll(codec.serializeAssistant(split.content, split.reasoning, parsed, doneCalls));
        if (openRouter && channel === "toolcall") {
          for (const call of doneCalls) session.appendAll(codec.serializeObservation({
            callId: call.id, name: call.name, arguments: call.arguments, ok: true, output: "Completion accepted.",
          }));
        }
        checkpoint();
        return finish("done", doneAction.summary);
      };
      if (!confirmDone) return accept();
      if (pendingDone === null) {
        pendingDone = normalizeSummary(doneAction.summary);
        handBack(confirmationChallenge(doneAction.summary, channel), doneCalls);
        emit({ type: "notice", level: "info", text: "completion proposed; awaiting confirmation" });
        checkpoint();
        continue;
      }
      if (doneAction.confirm !== true) {
        handBack(
          "That was not a confirmation. To end the session, repeat the same summary with " +
            "`confirm: true`. To keep working, take the next action instead.",
          doneCalls,
        );
        emit({ type: "notice", level: "warn", text: "completion not confirmed; session continues" });
        checkpoint();
        continue;
      }
      if (normalizeSummary(doneAction.summary) !== pendingDone) {
        const proposed = pendingDone;
        if (!openRouter) pendingDone = null;
        handBack(
          `The confirmation did not match the summary you proposed:\n\n${proposed}\n\n` +
            "Repeat that summary verbatim with `confirm: true`, or keep working.",
          doneCalls,
        );
        emit({ type: "notice", level: "warn", text: "confirmation summary did not match" });
        checkpoint();
        continue;
      }
      // The confirming turn goes into the transcript like any other before
      // the session ends. Without it the record stopped at the harness's
      // challenge, so a conversation continued from here — and a trajectory
      // exported from here — showed the model asked to confirm and never
      // answering.
      return accept();
    }
    // Any other action withdraws a pending proposal: the model went back to
    // work, so the completion it proposed is no longer the state of the world.
    pendingDone = null;

    const calls: ToolInvocation[] = toolActions.map((a) => ({
      id: nextId(),
      name: a.name,
      arguments: a.arguments,
      repaired: a.repaired,
      validated: true,
    }));

    session.appendAll(codec.serializeAssistant(split.content, split.reasoning, parsed, calls));

    let anyFailure = false;
    let combinedOutput = "";
    for (const [index, call] of calls.entries()) {
      if (signal?.aborted) {
        // The assistant already advertised the entire batch. Close each unused
        // call explicitly so a resumed transcript has no dangling tool calls,
        // without emitting execution events or durable intent for skipped work.
        for (const skipped of calls.slice(index)) {
          session.appendAll(codec.serializeObservation({
            callId: skipped.id,
            name: skipped.name,
            arguments: skipped.arguments,
            output: "Tool call not executed: the session was cancelled before this call started.",
            ok: false,
          }));
        }
        checkpoint();
        return finish("aborted");
      }
      emit({ type: "tool_start", call });
      // Durable intent, written before anything runs. Without it, a crash mid
      // `apply_patch` is indistinguishable from a crash before it.
      checkpoint({
        id: call.id,
        name: call.name,
        argumentsHash: callDigest(call.name, call.arguments),
        mutating: isMutating(call.name),
      });
      const started = Date.now();
      const result = await executor.run(call, signal);
      // Cutting a result envelope destroys both JSON and the handle needed to
      // recover omitted data. The MCP host enforces its own serialized budget.
      const output = result.bounded ? result.output : clampOutput(result.output);
      emit({ type: "tool_end", id: call.id, ok: result.ok, output, ms: Date.now() - started });
      session.appendAll(
        codec.serializeObservation({
          callId: call.id,
          name: call.name,
          arguments: call.arguments,
          output,
          ok: result.ok,
        }),
      );
      combinedOutput += output;
      lastObservation = output;
      if (!result.ok) anyFailure = true;
      checkpoint();
    }

    if (signal?.aborted) return finish("aborted");
    const verdict = guard.observe(LoopGuard.signature(calls), combinedOutput);
    const step = guard.escalate(verdict, loopWarnings);
    if (step === "stop") {
      emit({ type: "loop_detected", signature: verdict.signature.slice(0, 120), repeats: verdict.repeats });
      return finish("loop_detected");
    }
    if (step === "warn") {
      // The repetition goes back to the model before it costs the session. A
      // `notice` rather than a new event type: the screen, the journal and
      // the metrics already know what to do with one, and the session has not
      // ended, so `loop_detected` would be reported as an ending that was not.
      session.appendAll(codec.serializeHarnessTurn(loopReminder(calls, combinedOutput, verdict.repeats, guard.warnings >= loopWarnings)));
      emit({
        type: "notice",
        level: "warn",
        text:
          (verdict.repeats > 1
            ? `loop guard: ${verdict.signature.slice(0, 120)} repeated ${verdict.repeats}× with the same output`
            : "loop guard: turns keep returning the same output") +
          `; reminder ${guard.warnings}/${loopWarnings}`,
      });
    }

    // The tool-failure repair turn.
    //
    // This is a product behaviour: a command exited non-zero, and the model is
    // handed the output rather than left to guess. It is deliberately *not* the
    // one-repair protocol from the pruning literature, which grades a first
    // attempt with an external test suite and shows the model the failing case
    // exactly once. Reporting one as the other would claim a result this loop
    // has not produced.
    //
    // Not on a turn that just got a loop reminder: that already shows the
    // output and says not to repeat the call, and two instructions in a row
    // about the same failure read as two problems.
    if (anyFailure && repairsThisTask < maxRepairs && step !== "warn") {
      repairsThisTask++;
      emit({ type: "repair", kind: "tool_failure", reason: "tool failure", attempt: repairsThisTask, max: maxRepairs });
      await lifecycle("OnRepair", "tool failure");
      session.appendAll(
        codec.serializeHarnessTurn(
          "The command above failed. Read its output carefully, identify the specific cause, " +
            "and fix it. Do not repeat the same command unchanged.",
        ),
      );
    } else if (!anyFailure) {
      repairsThisTask = 0;
    }
    checkpoint();
  }

  return finish("turn_limit");
}

function confirmationChallenge(summary: string, channel: ChannelId): string {
  const how =
    channel === "toolcall"
      ? "call `done` again with the same `summary` and `confirm: true`"
      : channel === "object"
        ? 'reply with the same "summary" plus "task_complete": true and "confirm": true'
        : "repeat the same <summary> with <task_complete>true</task_complete> and <confirm>true</confirm>";
  return [
    "Before this counts as finished: is the task actually complete? Ending the session",
    "means no further changes are possible.",
    "",
    "You proposed this summary:",
    "",
    summary,
    "",
    `If that is right, ${how}. If not, keep working — take the next action instead.`,
  ].join("\n");
}

function refusalPrompt(refusals: readonly Refusal[], channel: ChannelId): string {
  const lines = refusals.map((r) => `  - ${r.detail}`);
  const advice = refusals.some(
    (r) => r.kind === "output_truncated" || r.kind === "incomplete_payload",
  )
    ? "Emit the whole action again from the start. Keep long arguments — patches especially — short enough to finish in one response."
    : refusals.some((r) => r.kind === "mixed_done")
      ? "Send either the remaining actions or `done`, not both in one turn."
      : "Check each argument against the schema you were given: required fields, types, and no extra keys.";
  return [
    "None of the actions in that turn were run. The harness refuses a turn as a whole rather",
    "than applying part of it, so the repository is exactly as you left it.",
    "",
    ...lines,
    "",
    advice,
    "",
    repairPrompt("", channel).trim(),
  ].join("\n");
}

/**
 * What to say after a turn that produced no action.
 *
 * The first version of this said the same three sentences every time, and one
 * task received them eleven times in a row. Two things changed.
 *
 * It escalates. The observed failure is specific — the model writes one
 * sentence announcing an action ("Let me write the file directly:") and then
 * stops, a median of 37 completion tokens — so from the second attempt the
 * instruction names that behaviour instead of describing well-formed syntax in
 * the abstract, and from the third it asks for the action with no prose at all.
 *
 * It carries state. An instruction that repeats the format rules gives a stuck
 * model nothing to act on; the tail of the last tool output is the thing it was
 * about to respond to.
 *
 * `cleanReply` is the turn that parsed fine and simply carried no action — a
 * greeting, an answer, or the announce-then-stop failure — as opposed to broken
 * syntax. There the format lecture is noise and, worse, an invitation to invent
 * work: the observed harm is a model with no real task running `bash` around the
 * filesystem to find something to do. So it is steered to `done` first, and told
 * in as many words not to go looking.
 */
function repairPrompt(
  problem: string,
  channel: ChannelId,
  attempt = 1,
  lastObservation = "",
  cleanReply = false,
): string {
  const how = cleanReply
    ? "If the task is already complete, or the message only needs an answer, call `done` now" +
      " with that answer as the summary. Otherwise take the next concrete step toward the task" +
      " above — do not read files or run commands looking for unrelated work to do."
    : channel === "toolcall"
      ? "Emit a well-formed `<tool_call>` block. Watch backslashes: inside JSON strings, shell `$` and regex metacharacters must be escaped or avoided."
      : channel === "object"
        ? "Reply with a single well-formed JSON object matching the schema you were given."
        : "Reply with the XML shape you were given. Command bodies are verbatim — do not escape anything inside them.";

  const parts = [problem, "", how];

  if (attempt >= 2) {
    parts.push(
      "",
      "You have now ended two turns without acting. Do not announce what you are" +
        " about to do — a turn that says \"let me write the file\" and stops has" +
        " done nothing. Put the action in this turn.",
    );
    const tail = lastObservation.trim().split("\n").slice(-20).join("\n");
    if (tail) {
      parts.push("", "The last tool output, which is what you were responding to:", "", tail);
    }
  }
  if (attempt >= 3) {
    parts.push("", "Reply with the action and nothing else. No preamble, no explanation.");
  }

  parts.push(
    "",
    "Every turn must contain at least one action, and the task ends only by calling `done`.",
  );
  return parts.join("\n");
}

/**
 * What the model reads when the loop guard first trips.
 *
 * Concrete on purpose: the call it keeps making and the output that keeps
 * coming back, because a generic "you are looping" gives a stuck model
 * nothing it did not already have. Both are capped, since the output is
 * already in the transcript once and the point is recognition, not a copy.
 * The waiting case gets its own line because the `term` tool itself tells the
 * model to send empty keystrokes to wait longer, so repeating that is the
 * model following instructions, and it needs a way forward that is not the
 * same call again. Only the last reminder says the session will end, because
 * only then is that true.
 */
function loopReminder(
  calls: readonly ToolInvocation[],
  output: string,
  repeats: number,
  last: boolean,
): string {
  const shown = calls
    .map((c) => {
      const args = JSON.stringify(c.arguments);
      return `  - ${c.name} ${args.length > 300 ? `${args.slice(0, 300)}…` : args}`;
    })
    .join("\n");
  const tail = output.trim().split("\n").slice(-20).join("\n").slice(-1500);
  const waiting = calls.length > 0 && calls.every((c) => c.name === "term" && c.arguments["keystrokes"] === "");
  const parts = [
    repeats > 1
      ? `You have made the same call ${repeats} turns in a row, and it returned the same output each time:`
      : "Your last several turns returned the same output each time. The latest call was:",
    "",
    shown,
    "",
    "The output that keeps coming back:",
    "",
    tail === "" ? "(empty)" : tail,
    "",
  ];
  if (waiting) {
    parts.push(
      "Waiting again with empty keystrokes has not changed anything. If a command is still running,",
      "check its progress another way (its output files, a status command) or interrupt it with C-c.",
      "",
    );
  }
  parts.push(
    "Repeating it unchanged will not produce anything new. If the task is complete, call `done`.",
    "Otherwise change approach: different arguments, a different tool, or a check of why the",
    "result is not moving.",
  );
  if (last) parts.push("", "This is the last reminder: another turn that repeats this ends the session.");
  return parts.join("\n");
}

function hashTools(names: string[]): string {
  // Not cryptographic — just a stable fingerprint of the frozen tool list, so
  // the status line can show at a glance whether the prefix still matches.
  let h = 2166136261;
  for (const ch of names.join(" ")) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export type { LoopEvent };
