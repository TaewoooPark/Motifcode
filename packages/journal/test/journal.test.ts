/**
 * The journal.
 *
 * Three of these tests exist because the v1 behaviour they replace was
 * confidently wrong in a way that flattered the numbers: a subagent could label
 * the run, a crashed run disappeared from the listing, and the model's own
 * `done` counted as success.
 */

import { mkdtempSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PROVIDERS, resumeBlock, runLoop, type LoopCheckpoint } from "@motifcode/core";
import { CORE_TOOLS } from "@motifcode/tools";
import { ScriptedTransport, toolCallBody } from "@motifcode/replay";
import {
  Journal,
  checkResumable,
  listSessions,
  loadResume,
  newHeader,
  parseJournal,
  summarize,
  type GraderResult,
  type JournalEnvelopeV2,
  type ScopeIdentity,
} from "../src/index.js";

type Message = LoopCheckpoint["messages"][number];

const ROOT: ScopeIdentity = { scopeId: "root", scopeKind: "root" };
const CHILD: ScopeIdentity = {
  scopeId: "sub-explorer-001",
  scopeKind: "subagent",
  parentScopeId: "root",
  agentName: "explorer",
};

function header(overrides: Partial<Parameters<typeof newHeader>[0]> = {}) {
  return newHeader({
    runId: "run-1",
    cwd: "/repo",
    model: "Motif-3",
    endpoint: "http://127.0.0.1:8080",
    systemHash: "sys-hash",
    toolSchemaHash: "tools-hash",
    harnessVersion: "0.0.1",
    config: {
      initialChannel: "toolcall",
      channelPolicy: "fixed",
      temperature: 1,
      topP: 0.95,
      maxTurns: 100,
      maxRepairs: 2,
    },
    ...overrides,
  });
}

function newJournal(): Journal {
  const dir = mkdtempSync(join(tmpdir(), "motif-journal-"));
  return new Journal(join(dir, "s.jsonl"), header());
}

function checkpoint(overrides: Partial<LoopCheckpoint> = {}): LoopCheckpoint {
  return {
    scopeId: "root",
    afterSeq: 1,
    messages: [{ role: "user", content: "t" }],
    turn: 3,
    currentChannel: "toolcall",
    initialChannel: "toolcall",
    breakage: {
      options: { consecutiveLimit: 2, rateLimit: 0.25, window: 12, hardLimit: 20 },
      state: { attempts: 3, failures: 0, repairs: 0, consecutive: 0 },
      recent: [false, false, false],
    },
    loopGuard: {
      options: { repeatLimit: 3, stallLimit: 4 },
      lastSignature: "",
      repeats: 0,
      lastOutput: "",
      stalls: 0,
    },
    repairsThisTask: 0,
    pendingDone: null,
    nextCallSequence: 4,
    transportErrors: 0,
    repo: { cwd: "/repo" },
    ...overrides,
  };
}

const grade = (status: GraderResult["status"]): GraderResult => ({
  status,
  score: status === "passed" ? 1 : 0,
  graderName: "toy",
  graderVersion: "1",
  startedAt: "2026-08-20T00:00:00Z",
  finishedAt: "2026-08-20T00:00:01Z",
});

/* ------------------------------------------------------------------ */

describe("writing", () => {
  it("writes the header once and stamps every record with its scope", () => {
    const j = newJournal();
    j.record(ROOT, { t: "scope_start", task: "do it", initialMessages: [] });
    j.record(CHILD, { t: "scope_start", task: "look", initialMessages: [] });
    j.sinkFor(ROOT)({ type: "turn_start", turn: 1 });

    const parsed = parseJournal(readFileSync(j.path, "utf8"));
    expect(parsed.header?.runId).toBe("run-1");
    expect(parsed.records.map((r) => r.scopeId)).toEqual(["root", "sub-explorer-001", "root"]);
    expect(parsed.records[1]!.parentScopeId).toBe("root");
    expect(parsed.records.map((r) => r.seq)).toEqual([1, 2, 3]);
  });

  it("creates the file readable only by its owner", () => {
    const j = newJournal();
    j.record(ROOT, { t: "scope_start", task: "t", initialMessages: [] });
    // Journals hold tool output, hook payloads and whatever the repository
    // printed. Default permissions would put that in every process's reach.
    expect(statSync(j.path).mode & 0o777).toBe(0o600);
  });
});

/* ------------------------------------------------------------------ */

describe("a subagent cannot label the run", () => {
  it("takes the outcome from the root scope, not the first ending", () => {
    // The v1 bug, exactly: `.find` on the first `session_end` meant a child
    // finishing first labelled a run whose root had lost the server.
    const j = newJournal();
    j.record(ROOT, { t: "scope_start", task: "t", initialMessages: [] });
    j.record(CHILD, { t: "scope_end", result: { endReason: "done", summary: "found it", turns: 4 } });
    j.record(ROOT, { t: "scope_end", result: { endReason: "transport_error", turns: 9 } });

    const s = summarize(j.path, readFileSync(j.path, "utf8"))!;
    expect(s.outcome).toBe("transport_error");
  });

  it("reports the run as interrupted when the root never ended", () => {
    const j = newJournal();
    j.record(ROOT, { t: "scope_start", task: "t", initialMessages: [] });
    j.record(CHILD, { t: "scope_end", result: { endReason: "done", turns: 2 } });

    const s = summarize(j.path, readFileSync(j.path, "utf8"))!;
    expect(s.outcome).toBe("interrupted");
  });

  it("counts root and child events separately", () => {
    const j = newJournal();
    j.sinkFor(ROOT)({ type: "turn_start", turn: 1 });
    j.sinkFor(CHILD)({ type: "turn_start", turn: 1 });
    j.sinkFor(CHILD)({ type: "turn_start", turn: 2 });

    const s = summarize(j.path, readFileSync(j.path, "utf8"))!;
    expect(s.rootEvents).toBe(1);
    expect(s.childEvents).toBe(2);
  });

  it("keeps two runs of the same agent in separate scopes", () => {
    const j = newJournal();
    const a = { ...CHILD, scopeId: "sub-explorer-001" };
    const b = { ...CHILD, scopeId: "sub-explorer-002" };
    j.sinkFor(a)({ type: "turn_start", turn: 1 });
    j.sinkFor(b)({ type: "turn_start", turn: 1 });
    const parsed = parseJournal(readFileSync(j.path, "utf8"));
    expect(new Set(parsed.records.map((r) => r.scopeId)).size).toBe(2);
  });
});

/* ------------------------------------------------------------------ */

describe("a crashed run stays in the record", () => {
  it("keeps everything before a half-written final line", () => {
    // v1 parsed every line strictly, so one truncated tail removed the whole
    // file from the listing — and the truncated tail is what a hard kill
    // leaves. The runs most likely to vanish were the ones that crashed.
    const j = newJournal();
    j.record(ROOT, { t: "scope_start", task: "t", initialMessages: [] });
    j.sinkFor(ROOT)({ type: "turn_start", turn: 1 });
    const text = readFileSync(j.path, "utf8");
    const truncated = text.slice(0, text.length - 20);
    writeFileSync(j.path, truncated, "utf8");

    const parsed = parseJournal(truncated);
    expect(parsed.truncatedTail).toBe(true);
    expect(parsed.records).toHaveLength(1);

    const listed = listSessions(join(j.path, ".."));
    expect(listed).toHaveLength(1);
    expect(listed[0]!.outcome).toBe("interrupted");
    expect(listed[0]!.truncatedTail).toBe(true);
  });

  it("reads a file whose last record is complete but unterminated", () => {
    const j = newJournal();
    j.record(ROOT, { t: "scope_end", result: { endReason: "done", turns: 1 } });
    const text = readFileSync(j.path, "utf8").replace(/\n$/, "");
    const parsed = parseJournal(text);
    expect(parsed.truncatedTail).toBe(false);
    expect(summarize(j.path, text)!.outcome).toBe("done");
  });

  it("refuses to salvage corruption in the middle", () => {
    const j = newJournal();
    j.sinkFor(ROOT)({ type: "turn_start", turn: 1 });
    j.sinkFor(ROOT)({ type: "turn_start", turn: 2 });
    const lines = readFileSync(j.path, "utf8").split("\n");
    lines[1] = "{ not json";
    const parsed = parseJournal(lines.join("\n"));
    expect(parsed.corruption).toBeDefined();
  });

  it("refuses a journal whose sequence numbers jump", () => {
    const j = newJournal();
    j.sinkFor(ROOT)({ type: "turn_start", turn: 1 });
    j.sinkFor(ROOT)({ type: "turn_start", turn: 2 });
    const lines = readFileSync(j.path, "utf8").trim().split("\n");
    const bad = JSON.parse(lines[2]!) as { seq: number };
    bad.seq = 9;
    lines[2] = JSON.stringify(bad);
    const parsed = parseJournal(lines.join("\n") + "\n");
    expect(parsed.corruption).toContain("sequence jumped");
  });
});

/* ------------------------------------------------------------------ */

describe("done is not a grade", () => {
  it("keeps the agent's ending and the grader's verdict apart", () => {
    const j = newJournal();
    j.record(ROOT, { t: "scope_end", result: { endReason: "done", summary: "fixed it", turns: 7 } });
    j.record(ROOT, { t: "grade", grade: grade("failed") });

    const s = summarize(j.path, readFileSync(j.path, "utf8"))!;
    // The agent believes it finished. The grader disagrees. Both are true
    // statements about different things, and only one of them is a score.
    expect(s.outcome).toBe("done");
    expect(s.grade?.status).toBe("failed");
    expect(s.grade?.score).toBe(0);
  });

  it("leaves the grade absent when nothing graded the run", () => {
    const j = newJournal();
    j.record(ROOT, { t: "scope_end", result: { endReason: "done", turns: 1 } });
    expect(summarize(j.path, readFileSync(j.path, "utf8"))!.grade).toBeUndefined();
  });

  it("does not let a child's grade stand in for the root's", () => {
    const j = newJournal();
    j.record(CHILD, { t: "grade", grade: grade("passed") });
    j.record(ROOT, { t: "scope_end", result: { endReason: "done", turns: 1 } });
    expect(summarize(j.path, readFileSync(j.path, "utf8"))!.grade).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */

describe("resume", () => {
  const current = { systemHash: "sys-hash", toolSchemaHash: "tools-hash", model: "Motif-3" };

  function interrupted(cp = checkpoint()): Journal {
    const j = newJournal();
    j.record(ROOT, { t: "scope_start", task: "fix the parser", initialMessages: [] });
    j.record(ROOT, { t: "checkpoint", state: cp });
    return j;
  }

  it("restores the last checkpoint and the original task", () => {
    const j = interrupted();
    const state = loadResume(j.path);
    expect(state.interrupted).toBe(true);
    expect(state.task).toBe("fix the parser");
    expect(state.checkpoint?.turn).toBe(3);
    expect(checkResumable(state, current)).toBeNull();
  });

  it("refuses a changed tool schema", () => {
    const state = loadResume(interrupted().path);
    expect(checkResumable(state, { ...current, toolSchemaHash: "different" })).toContain(
      "tool schemas changed",
    );
  });

  it("refuses a changed system prompt", () => {
    const state = loadResume(interrupted().path);
    expect(checkResumable(state, { ...current, systemHash: "different" })).toContain(
      "system prompt changed",
    );
  });

  it("refuses a changed model", () => {
    const state = loadResume(interrupted().path);
    expect(checkResumable(state, { ...current, model: "something-else" })).toContain("Motif-3");
  });

  it.each(["infron", "morphfactory"] as const)("resumes the same Motif-3 across %s and OpenRouter model IDs", (provider) => {
    const state = loadResume(interrupted().path);
    state.header.model.id = PROVIDERS[provider].model;
    state.header.serving.endpoint = PROVIDERS[provider].endpoint;
    const target = { ...current, ...PROVIDERS.openrouter };
    expect(checkResumable(state, target)).toBeNull();
    expect(checkResumable(state, { ...target, systemHash: "different" })).toContain("system prompt changed");
    expect(checkResumable(state, { ...target, endpoint: "https://example.com/api" })).toContain("recorded against model");
    expect(checkResumable(state, { ...target, model: "motif-technologies/other" })).toContain("recorded against model");
    state.header.serving.endpoint = "https://example.com/api";
    expect(checkResumable(state, target)).toContain("recorded against model");
  });

  it("refuses to resume a finished session", () => {
    const j = interrupted();
    j.record(ROOT, { t: "scope_end", result: { endReason: "done", turns: 3 } });
    expect(checkResumable(loadResume(j.path), current)).toContain("already ended");
  });

  it("refuses when a mutating tool was in flight", () => {
    // The process died while `apply_patch` was running. Whether it applied is
    // not knowable from here, and re-running it is not a recovery.
    const j = interrupted(
      checkpoint({
        inFlightTool: { id: "root-c4", name: "apply_patch", argumentsHash: "abc", mutating: true },
      }),
    );
    const blocker = checkResumable(loadResume(j.path), current);
    expect(blocker).toContain("apply_patch");
    expect(blocker).toContain("unknowable");
  });

  it("allows resume when the in-flight tool only read", () => {
    const j = interrupted(
      checkpoint({
        inFlightTool: { id: "root-c4", name: "read", argumentsHash: "abc", mutating: false },
      }),
    );
    expect(checkResumable(loadResume(j.path), current)).toBeNull();
  });

  it.each([
    ["write", false, true],
    ["write", true, true],
    ["apply_patch", false, true],
    ["custom_mutation", true, true],
    ["read", false, false],
  ] as const)("agrees with core for %s with recorded mutating=%s", (name, mutating, blocked) => {
    const state = loadResume(interrupted(checkpoint({
      inFlightTool: { id: "root-c4", name, argumentsHash: "abc", mutating },
    })).path);
    expect(resumeBlock(state.checkpoint!, null) !== null).toBe(blocked);
    const reason = checkResumable(state, current);
    if (blocked) {
      expect(reason).toContain(`\`${name}\``);
      expect(reason).toContain("Inspect the working tree, then start a new run");
    } else {
      expect(reason).toBeNull();
    }
    expect(checkResumable({ ...state, corruption: "broken record" }, current)).toContain("corrupt");
    expect(checkResumable(state, { ...current, model: "other" })).toContain("now other");
  });

  it.each(["before", "intent", "effect", "observation", "truncated", "complete"] as const)(
    "uses the last recorded checkpoint when a write stops at %s",
    async (stopAt) => {
      const j = newJournal();
      j.record(ROOT, { t: "scope_start", task: "write the marker", initialMessages: [] });
      let executed = false;
      const stopped = new Error("simulated interruption");
      await expect(runLoop({
        tools: [...CORE_TOOLS],
        system: () => "You are motifcode.",
        userTask: "write the marker",
        transport: new ScriptedTransport([toolCallBody("write", { path: "marker", content: "written" })]),
        executor: { run: async () => {
          // The fake executor can have an effect before the observation reaches the journal.
          executed = true;
          if (stopAt === "effect") throw stopped;
          return { ok: true, output: "written" };
        } },
        emit: (event) => {
          j.sinkFor(ROOT)(event);
          if (stopAt === "observation" && event.type === "tool_end") throw stopped;
        },
        onCheckpoint: (cp) => {
          const completed = cp.messages.some((m) => m.role === "tool");
          if (stopAt === "truncated" && completed) {
            // A partially appended completion must leave the preceding intent authoritative.
            writeFileSync(j.path, readFileSync(j.path, "utf8") + '{"v":2,"record":{"t":"checkpoint"');
            throw stopped;
          }
          j.checkpointFor(ROOT)(cp);
          if (stopAt === "before" || (stopAt === "intent" && cp.inFlightTool) || completed) throw stopped;
        },
      })).rejects.toBe(stopped);

      const state = loadResume(j.path);
      const uncertain = stopAt !== "before" && stopAt !== "complete";
      expect(executed).toBe(stopAt !== "before" && stopAt !== "intent");
      expect(state.truncatedTail).toBe(stopAt === "truncated");
      expect(state.checkpoint!.messages.some((m) => m.role === "tool")).toBe(stopAt === "complete");
      expect(resumeBlock(state.checkpoint!, null) !== null).toBe(uncertain);
      expect(checkResumable(state, current) !== null).toBe(uncertain);
      if (uncertain) expect(state.checkpoint!.inFlightTool).toMatchObject({ name: "write", mutating: true });
    },
  );

  it("refuses when no checkpoint was ever written", () => {
    const j = newJournal();
    j.record(ROOT, { t: "scope_start", task: "t", initialMessages: [] });
    expect(checkResumable(loadResume(j.path), current)).toContain("no checkpoint");
  });
});

/* ------------------------------------------------------------------ */

describe("checkpoints grow with the session, not its square", () => {
  it("keeps a 100-turn run linear and restores its exact transcript", async () => {
    // Every checkpoint used to carry the whole transcript, about four a turn:
    // 100 turns of 4 KB output was 88 MB, some 200 times the transcript, and a
    // few hundred turns made a file no reader could load. What remains per
    // checkpoint is bounded by one turn — the new messages and the loop
    // guard's copy of the last output — so the file stays a small multiple of
    // what the run said.
    const j = newJournal();
    const output = "x".repeat(4000);
    const turns = 100;
    let last: LoopCheckpoint | undefined;
    await runLoop({
      tools: [...CORE_TOOLS],
      system: () => "You are motifcode.",
      userTask: "read everything",
      transport: new ScriptedTransport(Array.from({ length: turns }, (_, i) => toolCallBody("read", { path: `f${i}` }))),
      maxTurns: turns,
      executor: { run: async (call) => ({ ok: true, output: call.id + output }) },
      emit: j.sinkFor(ROOT),
      onCheckpoint: (cp) => {
        last = cp;
        j.checkpointFor(ROOT)(cp);
      },
    });
    const transcript = JSON.stringify(last!.messages).length;
    expect(last!.messages.filter((m) => m.role === "tool")).toHaveLength(turns);
    expect(statSync(j.path).size).toBeLessThan(10 * transcript);
    expect(loadResume(j.path).checkpoint).toEqual(last);
  });

  it("rebuilds every checkpoint across a dropped turn, a restart and a child scope", () => {
    const j = newJournal();
    const sys = { role: "system" as const, content: "sys" };
    const task = { role: "user" as const, content: "task" };
    const a1 = { role: "assistant" as const, content: "", tool_calls: [{ id: "c1", type: "function" as const, function: { name: "read", arguments: { path: "a" } } }] };
    const t1 = { role: "tool" as const, tool_call_id: "c1", content: "A" };
    const root: Message[][] = [
      [sys, task],
      [sys, task, a1],
      [sys, task, a1, t1],
      // A no-action turn dropped and replaced by a nudge.
      [sys, task, a1, { role: "user", content: "nudge" }],
      // A channel change: a new system turn, nothing shared.
      [{ role: "system", content: "sys2" }, { role: "user", content: "task again" }],
      [{ role: "system", content: "sys2" }, { role: "user", content: "task again" }, { role: "assistant", content: "done" }],
    ];
    const child: Message[][] = [[sys, { role: "user", content: "look" }], [sys, { role: "user", content: "look" }, { role: "assistant", content: "seen" }]];
    const written: [string, Message[]][] = [];
    // Shallow copies each time, as the loop hands them over.
    const write = (scope: ScopeIdentity, messages: Message[]) => {
      j.checkpointFor(scope)(checkpoint({ scopeId: scope.scopeId, messages: messages.map((m) => ({ ...m })) }));
      written.push([scope.scopeId, messages]);
    };
    write(ROOT, root[0]!);
    write(CHILD, child[0]!);
    for (const m of root.slice(1, 4)) write(ROOT, m);
    write(CHILD, child[1]!);
    for (const m of root.slice(4)) write(ROOT, m);

    // A caller that keeps appending to the array it already handed over must
    // not make the earlier checkpoint look like it held the later messages.
    const reused: Message[] = [sys, task];
    j.checkpointFor(CHILD)(checkpoint({ scopeId: CHILD.scopeId, messages: reused }));
    written.push([CHILD.scopeId, [sys, task]]);
    reused.push({ role: "assistant", content: "more" });
    j.checkpointFor(CHILD)(checkpoint({ scopeId: CHILD.scopeId, messages: reused }));
    written.push([CHILD.scopeId, [sys, task, { role: "assistant", content: "more" }]]);

    const raw = readFileSync(j.path, "utf8").trim().split("\n").slice(1).map((l) => JSON.parse(l) as { record: Record<string, unknown> });
    expect(raw.filter((l) => l.record["messagesBase"] !== undefined).length).toBeGreaterThan(raw.length / 2);
    const parsed = parseJournal(readFileSync(j.path, "utf8"));
    expect(parsed.corruption).toBeUndefined();
    expect(parsed.records.map((r) => [r.scopeId, r.record.t === "checkpoint" ? r.record.state.messages : null])).toEqual(written);
    expect(loadResume(j.path).checkpoint?.messages).toEqual(root.at(-1));
  });

  it("still reads checkpoints that carry the whole transcript", () => {
    // Every journal written before deltas, and any fixture that rewrites one.
    const runId = header().runId;
    const lines = [
      JSON.stringify({ t: "header", header: header() }),
      ...[[{ role: "user", content: "t" }], [{ role: "user", content: "t" }, { role: "assistant", content: "ok" }]].map((messages, i) =>
        JSON.stringify({ v: 2, seq: i + 1, at: "2026-08-20T00:00:00Z", runId, scopeId: "root", scopeKind: "root", record: { t: "checkpoint", state: checkpoint({ messages: messages as Message[] }) } })),
    ];
    const dir = mkdtempSync(join(tmpdir(), "motif-journal-"));
    const path = join(dir, "old.jsonl");
    writeFileSync(path, lines.join("\n") + "\n");
    expect(loadResume(path).checkpoint?.messages).toEqual([{ role: "user", content: "t" }, { role: "assistant", content: "ok" }]);
    expect(listSessions(dir)).toHaveLength(1);
  });

  it("refuses a delta whose base checkpoint is missing", () => {
    const j = newJournal();
    j.checkpointFor(ROOT)(checkpoint({ messages: [{ role: "user", content: "t" }] }));
    j.checkpointFor(ROOT)(checkpoint({ messages: [{ role: "user", content: "t" }, { role: "assistant", content: "ok" }] }));
    const lines = readFileSync(j.path, "utf8").trim().split("\n");
    const first = JSON.parse(lines[1]!) as JournalEnvelopeV2;
    first.record = { t: "event", event: { type: "turn_start", turn: 1 } };
    lines[1] = JSON.stringify(first);
    const parsed = parseJournal(lines.join("\n") + "\n");
    expect(parsed.corruption).toContain("base checkpoint");
    expect(loadResume(j.path).checkpoint?.messages).toHaveLength(2);
  });
});
