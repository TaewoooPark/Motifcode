/**
 * The session journal.
 *
 * Append-only JSONL of everything that happened, written as it happens, so a
 * session survives the process that produced it. That is not a nice-to-have on
 * this stack: a model server going away mid-session — a rate limit, a gateway
 * timeout, a local engine falling over — is expected rather than exceptional,
 * and a two-hour run vanishing with it is the kind of experience users do not
 * return from.
 *
 * Three things about v2 are corrections rather than additions.
 *
 * **Scopes.** Parent and every subagent wrote into one stream with no
 * namespace, and `toTrajectory` took the *first* `session_end` it found. A
 * child finishing first therefore labelled the run — so a root session that
 * crashed, timed out or lost the server could be exported as a success, on the
 * strength of a subagent having said `done`. Every record now carries a scope,
 * and only the root scope's ending describes the run.
 *
 * **Crash-safe reads.** Every line was parsed strictly, and one bad line made
 * the whole file disappear from `listSessions`. Since the bad line is almost
 * always the half-written last one after a hard kill, the runs most likely to
 * vanish were the runs that crashed — which is survivorship bias pointed
 * directly at the number being measured. A truncated tail is now expected and
 * reported; corruption in the middle is still refused, loudly.
 *
 * **`done` is not success.** The model saying it finished is a self-report. It
 * is not evidence that the tests pass, that the repository is intact, or that
 * an evaluator agrees. Grades come from a trusted grader outside the loop and
 * live in their own record, and every export that claims success reads that
 * record and not the agent's.
 */

import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PROVIDERS, providerForEndpoint, resumeBlock, type LoopCheckpoint, type LoopEvent, type SessionEndReason } from "@motifcode/core";
import type { ChannelId, Message } from "@motifcode/protocol";

export const JOURNAL_VERSION = 2;

/* ------------------------------------------------------------------ */
/* contracts                                                          */
/* ------------------------------------------------------------------ */

export interface JournalHeaderV2 {
  schemaVersion: 2;
  runId: string;
  startedAt: string;
  harness: { version: string; gitSha?: string };
  repository: { cwd: string; baseCommit?: string; initialTreeHash?: string };
  model: { id: string; checkpointSha256?: string; tokenizerSha256?: string };
  serving: { engine?: string; engineVersion?: string; configHash?: string; endpoint?: string };
  prompt: { systemHash: string; toolSchemaHash: string };
  config: {
    initialChannel: ChannelId;
    channelPolicy: "fixed" | "adaptive";
    temperature: number;
    topP: number;
    seed?: number;
    maxTurns: number;
    maxOutputTokens?: number;
    maxRepairs: number;
    wallTimeoutMs?: number;
  };
  benchmark?: {
    manifestId: string;
    instanceId: string;
    configId: string;
    replicate: number;
  };
}

/**
 * How the agent's own run ended.
 *
 * Deliberately says nothing about whether the work was any good. `done` means
 * the model proposed a completion and confirmed it when challenged — a claim,
 * made by the thing being measured.
 */
export interface AgentResult {
  endReason: SessionEndReason;
  summary?: string;
  turns: number;
}

/**
 * What a trusted grader found, run outside the agent's environment.
 *
 * `not_run` is a real value and must survive: a run whose grader never
 * executed is not a pass and is not a fail, and quietly dropping it from the
 * denominator is how a benchmark flatters whichever configuration crashes most.
 */
export interface GraderResult {
  status: "passed" | "failed" | "infra_error" | "not_run";
  score: number;
  graderName: string;
  graderVersion: string;
  graderImageDigest?: string;
  startedAt: string;
  finishedAt: string;
  exitCode?: number;
  tests?: { name: string; status: "passed" | "failed" | "error"; durationMs?: number }[];
  patchSha256?: string;
  stdoutArtifact?: string;
  stderrArtifact?: string;
}

export type ScopeKind = "root" | "subagent";

export type JournalRecordV2 =
  | { t: "scope_start"; initialMessages: Message[]; task: string }
  | { t: "event"; event: LoopEvent }
  | { t: "checkpoint"; state: LoopCheckpoint }
  | { t: "scope_end"; result: AgentResult }
  | { t: "grade"; grade: GraderResult }
  | { t: "resume"; fromSeq: number; previousRunId?: string };

export interface JournalEnvelopeV2 {
  v: 2;
  seq: number;
  at: string;
  runId: string;
  scopeId: string;
  parentScopeId?: string;
  scopeKind: ScopeKind;
  agentName?: string;
  record: JournalRecordV2;
}

export type JournalLine = { t: "header"; header: JournalHeaderV2 } | JournalEnvelopeV2;

/* ------------------------------------------------------------------ */
/* writing                                                            */
/* ------------------------------------------------------------------ */

export interface ScopeIdentity {
  scopeId: string;
  scopeKind: ScopeKind;
  parentScopeId?: string;
  agentName?: string;
}

const APPEND_EXISTING = constants.O_WRONLY | constants.O_APPEND;

/**
 * A checkpoint as it is written to disk.
 *
 * The loop checkpoints about four times a turn, and every checkpoint carried
 * the whole transcript, so the file grew with the square of the session: 200
 * turns of 4 KB tool output was 345 MB on disk, and by 280 turns the file was
 * past the longest string V8 will build — `listSessions` dropped it and
 * `loadResume` threw, which is the long run being unresumable exactly when it
 * mattered most. A checkpoint now names the previous checkpoint in its scope,
 * how many of its messages still stand, and only the messages after those.
 * `parseJournal` puts the full transcript back, so nothing that reads a parsed
 * journal sees the difference, and a checkpoint that does carry
 * `state.messages` — every one written before this, or one a test rewrote —
 * is read as complete exactly as before.
 */
type StoredCheckpoint = {
  t: "checkpoint";
  state: Omit<LoopCheckpoint, "messages"> & { messages?: Message[] };
  messagesBase?: number;
  messagesKeep?: number;
  messagesAppend?: Message[];
};

/**
 * Same message, judged without serialising it.
 *
 * The loop hands over a shallow copy of every message each time, so the
 * objects never match by reference — but their fields do: the content string
 * and the `tool_calls` array are the very values the session holds. The
 * context ledger is append-only and never rewrites a message in place, so a
 * field that is `===` has not changed. Anything else — a dropped turn, a
 * restart with a new system turn, a copy that went through JSON — compares
 * unequal and costs bytes, never correctness.
 */
function sameMessage(a: Message, b: Message): boolean {
  const left = a as unknown as Record<string, unknown>;
  const right = b as unknown as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(right, key) || left[key] !== right[key]) return false;
  }
  return true;
}

export class Journal {
  private headerWritten = false;
  private seq = 0;
  private expectedFile?: { dev: bigint; ino: bigint; size: bigint };
  /**
   * The last checkpoint written per scope, as a snapshot of its messages.
   *
   * A snapshot rather than the caller's array: a caller that pushed onto the
   * array it had already handed over would otherwise make the old checkpoint
   * look like it already held the new messages, and the delta would drop them.
   */
  private readonly checkpoints = new Map<string, { seq: number; messages: Message[] }>();

  constructor(
    readonly path: string,
    private readonly header: JournalHeaderV2,
    private readonly options: { allowExisting?: boolean } = {},
  ) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }

  private write(line: JournalLine, flags = APPEND_EXISTING): void {
    // Synchronous, and one record per write call. An async write that has not
    // flushed when the process dies is exactly the record you needed, and a
    // record split across two writes is the corrupt line that loses the file.
    const data = Buffer.from(JSON.stringify(line) + "\n", "utf8");
    const file = openSync(this.path, flags, 0o600);
    try {
      // Validate the opened file so a rotated journal or a truncated
      // transcript cannot acquire records that no longer follow its header.
      const { dev, ino, size } = fstatSync(file, { bigint: true });
      const expected = this.expectedFile;
      if (expected && (dev !== expected.dev || ino !== expected.ino || size !== expected.size)) {
        throw new Error(`Journal changed during the run: ${this.path}`);
      }
      writeFileSync(file, data);
      this.expectedFile = { dev, ino, size: size + BigInt(data.length) };
    } finally {
      closeSync(file);
    }
  }

  private ensureHeader(): void {
    if (this.headerWritten) return;
    // Only the header can create the file. Later records must never recreate
    // a journal that disappeared during the run.
    const flags = APPEND_EXISTING | constants.O_CREAT | (this.options.allowExisting ? 0 : constants.O_EXCL);
    this.write({ t: "header", header: this.header }, flags);
    this.headerWritten = true;
  }

  record(scope: ScopeIdentity, record: JournalRecordV2): number {
    this.ensureHeader();
    const stored = record.t === "checkpoint" ? this.encodeCheckpoint(scope.scopeId, record.state) : record;
    this.seq += 1;
    this.write({
      v: 2,
      seq: this.seq,
      at: new Date().toISOString(),
      runId: this.header.runId,
      scopeId: scope.scopeId,
      ...(scope.parentScopeId !== undefined ? { parentScopeId: scope.parentScopeId } : {}),
      scopeKind: scope.scopeKind,
      ...(scope.agentName !== undefined ? { agentName: scope.agentName } : {}),
      // The on-disk checkpoint form; `parseJournal` turns it back into a record.
      record: stored as JournalRecordV2,
    });
    // Only after the write: a checkpoint that never reached the file must not
    // become the base the next one is written against.
    if (record.t === "checkpoint") {
      this.checkpoints.set(scope.scopeId, { seq: this.seq, messages: record.state.messages.map((m) => ({ ...m })) });
    } else if (record.t === "scope_end") {
      // A finished subagent's transcript need not be held for the rest of the run.
      this.checkpoints.delete(scope.scopeId);
    }
    return this.seq;
  }

  /**
   * The previous checkpoint's surviving messages plus what came after them.
   *
   * The shared prefix may be shorter than the previous transcript: a turn that
   * produced nothing is dropped and replaced by a nudge, and writing the whole
   * transcript again for that would put the quadratic growth back on exactly
   * the runs that stall. With nothing shared — a new segment's system turn —
   * the checkpoint is written in full.
   */
  private encodeCheckpoint(scopeId: string, state: LoopCheckpoint): StoredCheckpoint {
    const previous = this.checkpoints.get(scopeId);
    const messages = state.messages;
    let keep = 0;
    if (previous) {
      const limit = Math.min(previous.messages.length, messages.length);
      while (keep < limit && sameMessage(previous.messages[keep]!, messages[keep]!)) keep++;
    }
    if (!previous || keep === 0) return { t: "checkpoint", state };
    const { messages: _full, ...rest } = state;
    return {
      t: "checkpoint",
      state: rest,
      messagesBase: previous.seq,
      messagesKeep: keep,
      messagesAppend: messages.slice(keep),
    };
  }

  /** An event sink bound to one scope, ready to hand to the loop. */
  sinkFor(scope: ScopeIdentity): (event: LoopEvent) => void {
    return (event) => {
      this.record(scope, { t: "event", event });
    };
  }

  checkpointFor(scope: ScopeIdentity): (state: LoopCheckpoint) => void {
    return (state) => {
      this.record(scope, { t: "checkpoint", state });
    };
  }
}

export function newHeader(opts: {
  runId: string;
  cwd: string;
  model: string;
  endpoint: string;
  systemHash: string;
  toolSchemaHash: string;
  harnessVersion: string;
  config: JournalHeaderV2["config"];
  baseCommit?: string;
}): JournalHeaderV2 {
  return {
    schemaVersion: 2,
    runId: opts.runId,
    startedAt: new Date().toISOString(),
    harness: { version: opts.harnessVersion },
    repository: { cwd: opts.cwd, ...(opts.baseCommit ? { baseCommit: opts.baseCommit } : {}) },
    model: { id: opts.model },
    serving: { endpoint: opts.endpoint },
    prompt: { systemHash: opts.systemHash, toolSchemaHash: opts.toolSchemaHash },
    config: opts.config,
  };
}

/* ------------------------------------------------------------------ */
/* reading                                                            */
/* ------------------------------------------------------------------ */

export interface ParsedJournal {
  header?: JournalHeaderV2;
  records: JournalEnvelopeV2[];
  /** The file ended mid-record. Expected after a hard kill. */
  truncatedTail: boolean;
  /** A line other than the last failed to parse, or sequence numbers broke. */
  corruptAtSeq?: number;
  corruption?: string;
}

/**
 * Parse a journal, surviving the one failure that is normal.
 *
 * A file that ends without a newline and whose final line is invalid JSON is a
 * process that died mid-write. Everything before it is intact, so it is kept
 * and the tail is flagged. Anything else — a bad line in the middle, a sequence
 * number that repeats or goes backwards, a run id that changes — is corruption,
 * and salvaging it would mean guessing at what is missing.
 */
export function parseJournal(text: string): ParsedJournal {
  const endsCleanly = text.length === 0 || text.endsWith("\n");
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();

  const out: ParsedJournal = { records: [], truncatedTail: false };
  let lastSeq = 0;
  let runId: string | undefined;
  const lastCheckpoint = new Map<string, { seq: number; messages: Message[] }>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    const isLast = i === lines.length - 1;
    let parsed: JournalLine;
    try {
      parsed = JSON.parse(line) as JournalLine;
    } catch {
      if (isLast && !endsCleanly) {
        out.truncatedTail = true;
        break;
      }
      out.corruptAtSeq = lastSeq;
      out.corruption = `line ${i + 1} is not valid JSON`;
      return out;
    }
    if ("t" in parsed && parsed.t === "header") {
      out.header = parsed.header;
      runId = parsed.header.runId;
      continue;
    }
    const env = parsed as JournalEnvelopeV2;
    if (env.v !== 2 || typeof env.seq !== "number") {
      out.corruptAtSeq = lastSeq;
      out.corruption = `line ${i + 1} is not a v2 envelope`;
      return out;
    }
    if (env.seq !== lastSeq + 1) {
      out.corruptAtSeq = env.seq;
      out.corruption = `sequence jumped from ${lastSeq} to ${env.seq}`;
      return out;
    }
    if (runId !== undefined && env.runId !== runId) {
      out.corruptAtSeq = env.seq;
      out.corruption = `run id changed from ${runId} to ${env.runId}`;
      return out;
    }
    if (env.record.t === "checkpoint") {
      // A checkpoint written as a delta is rebuilt here, once, so every reader
      // of a parsed journal gets the transcript in full. Its base must be the
      // last checkpoint of the same scope, which is the only one the writer
      // ever names; anything else means a record went missing, and guessing
      // at a transcript is worse than refusing it. A checkpoint that carries
      // its own `state.messages` is complete whatever else it says, and one
      // with neither is left exactly as written.
      const stored = env.record as StoredCheckpoint;
      if (Array.isArray(stored.state?.messages)) {
        lastCheckpoint.set(env.scopeId, { seq: env.seq, messages: stored.state.messages });
      } else if (stored.messagesBase !== undefined) {
        const base = lastCheckpoint.get(env.scopeId);
        const keep = stored.messagesKeep;
        if (
          base === undefined || base.seq !== stored.messagesBase || typeof keep !== "number" ||
          keep < 0 || keep > base.messages.length || !Array.isArray(stored.messagesAppend)
        ) {
          out.corruptAtSeq = env.seq;
          out.corruption = `checkpoint ${env.seq} names a base checkpoint this journal does not have`;
          return out;
        }
        const messages = [...base.messages.slice(0, keep), ...stored.messagesAppend];
        env.record = { t: "checkpoint", state: { ...stored.state, messages } };
        lastCheckpoint.set(env.scopeId, { seq: env.seq, messages });
      }
    }
    lastSeq = env.seq;
    out.records.push(env);
  }
  return out;
}

export type Outcome = SessionEndReason | "interrupted";

export interface SessionSummary {
  path: string;
  header: JournalHeaderV2;
  /** Records in the root scope only. Child work is counted separately. */
  rootEvents: number;
  childEvents: number;
  lastAt?: string;
  /** From the root scope's ending. A child finishing does not end the run. */
  outcome: Outcome;
  truncatedTail: boolean;
  grade?: GraderResult;
}

function rootScopeId(records: JournalEnvelopeV2[]): string | undefined {
  return records.find((r) => r.scopeKind === "root")?.scopeId;
}

export function summarize(path: string, text: string): SessionSummary | null {
  const parsed = parseJournal(text);
  if (!parsed.header) return null;
  if (parsed.corruption !== undefined) return null;

  const root = rootScopeId(parsed.records);
  const rootRecords = parsed.records.filter((r) => r.scopeId === root);
  const end = [...rootRecords].reverse().find((r) => r.record.t === "scope_end");
  const grade = [...rootRecords].reverse().find((r) => r.record.t === "grade");

  return {
    path,
    header: parsed.header,
    rootEvents: rootRecords.filter((r) => r.record.t === "event").length,
    childEvents: parsed.records.filter((r) => r.scopeId !== root && r.record.t === "event").length,
    lastAt: parsed.records[parsed.records.length - 1]?.at,
    // No root ending means the process went away without writing one, which on
    // this stack usually means the model server died rather than that the user
    // quit. Either way it is not a completion.
    outcome:
      end && end.record.t === "scope_end" ? end.record.result.endReason : "interrupted",
    truncatedTail: parsed.truncatedTail,
    ...(grade && grade.record.t === "grade" ? { grade: grade.record.grade } : {}),
  };
}

/**
 * Sessions in a directory, newest first.
 *
 * Truncated-tail runs are included. Dropping them would remove exactly the runs
 * that crashed, which is the population a stability comparison exists to
 * measure.
 */
export function listSessions(dir: string): SessionSummary[] {
  if (!existsSync(dir)) return [];
  const out: SessionSummary[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    const path = join(dir, name);
    try {
      const s = summarize(path, readFileSync(path, "utf8"));
      if (s) out.push(s);
    } catch {
      // Unreadable file, as opposed to an unparseable one. Nothing to report.
    }
  }
  return out.sort((a, b) => statSync(b.path).mtimeMs - statSync(a.path).mtimeMs);
}

/* ------------------------------------------------------------------ */
/* resume                                                             */
/* ------------------------------------------------------------------ */

export interface ResumeState {
  header: JournalHeaderV2;
  /** The last checkpoint written in the root scope, if any. */
  checkpoint?: LoopCheckpoint;
  task?: string;
  truncatedTail: boolean;
  corruption?: string;
  /** True when no root `scope_end` was written. */
  interrupted: boolean;
  finished: boolean;
}

export function loadResume(path: string): ResumeState {
  const parsed = parseJournal(readFileSync(path, "utf8"));
  if (!parsed.header) throw new Error(`${path} has no header record`);
  const root = rootScopeId(parsed.records);
  const rootRecords = parsed.records.filter((r) => r.scopeId === root);
  const lastCheckpoint = [...rootRecords].reverse().find((r) => r.record.t === "checkpoint");
  const start = rootRecords.find((r) => r.record.t === "scope_start");
  const end = rootRecords.find((r) => r.record.t === "scope_end");
  return {
    header: parsed.header,
    ...(lastCheckpoint && lastCheckpoint.record.t === "checkpoint"
      ? { checkpoint: lastCheckpoint.record.state }
      : {}),
    ...(start && start.record.t === "scope_start" ? { task: start.record.task } : {}),
    truncatedTail: parsed.truncatedTail,
    ...(parsed.corruption !== undefined ? { corruption: parsed.corruption } : {}),
    interrupted: end === undefined,
    finished: end !== undefined,
  };
}

/**
 * Why this session cannot be picked up where it left off.
 *
 * Fail-closed, and specific. "Cannot resume" with no reason invites the user to
 * try again with a flag; naming the mismatch tells them what would have to be
 * true instead.
 */
export function checkResumable(
  state: ResumeState,
  current: { systemHash: string; toolSchemaHash: string; model: string; endpoint?: string },
): string | null {
  if (state.corruption !== undefined) {
    return `this journal is corrupt (${state.corruption}); it cannot be salvaged`;
  }
  if (state.finished) {
    return "this session already ended; start a new run rather than resuming a finished one";
  }
  if (!state.checkpoint) {
    return "no checkpoint was written before the interruption; there is no state to restore";
  }
  if (state.header.prompt.toolSchemaHash !== current.toolSchemaHash) {
    return (
      "the tool schemas changed since this session was recorded. Resuming would render the " +
      "existing transcript against different tools and lose the prompt prefix"
    );
  }
  if (state.header.prompt.systemHash !== current.systemHash) {
    return "the system prompt changed since this session was recorded";
  }
  if (state.header.model.id !== current.model) {
    // Different providers publish the same Motif-3 under different model IDs.
    const recordedEndpoint = state.header.serving.endpoint;
    const before = recordedEndpoint && providerForEndpoint(recordedEndpoint);
    const after = current.endpoint && providerForEndpoint(current.endpoint);
    if (!before || !after || state.header.model.id !== PROVIDERS[before].model || current.model !== PROVIDERS[after].model) {
      return `recorded against model ${state.header.model.id}, now ${current.model}`;
    }
  }
  const blocker = resumeBlock(state.checkpoint, null);
  if (blocker?.kind === "execution_uncertain") {
    return (
      `the run stopped while \`${blocker.tool}\` (${blocker.id}) was running, and whether it ` +
      "took effect is unknowable from here. Inspect the working tree, then start a new run"
    );
  }
  return null;
}

export * from "./distil.js";
export * from "./redact.js";
