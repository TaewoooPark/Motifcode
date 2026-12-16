/**
 * The CLI, as a process, against an HTTP server.
 *
 * Every other test in this repo imports a function. That leaves one gap large
 * enough to hide a session in: the wiring between `main()` and the wire. A unit
 * test can prove `runLoop` puts the task in the first request and still tell you
 * nothing about whether the command-line path ever hands it one.
 *
 * So this file spawns the real entry point as a child process, points it at a
 * throwaway server, and reads what actually arrived over TCP. The assertions are
 * about request bodies, not about anything the harness reports of itself.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { settingsHash } from "@motifcode/hooks";
import { loadResume, parseJournal, type JournalEnvelopeV2 } from "@motifcode/journal";
import { systemPromptHash } from "@motifcode/protocol";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../..");
const MAIN = join(REPO, "packages/cli/src/main.ts");
const APPROVAL_TTY = join(HERE, "fixtures/approval-tty.cjs");

interface ChatBody {
  messages: { role: string; content?: string; tool_calls?: unknown[] }[];
  tools?: { function?: { name?: string } }[];
  prompt?: string;
  model?: string;
}

/** A stand-in model server that records what it was asked and replies from a script. */
class MockServer {
  private server!: Server;
  readonly bodies: ChatBody[] = [];
  readonly urls: string[] = [];
  readonly headers: Record<string, string | string[] | undefined>[] = [];
  port = 0;
  status = 200;
  /** Called when a held turn arrives; that request stays unanswered, like a model still thinking. */
  onHold?: () => void;
  private readonly held: ServerResponse[] = [];

  constructor(
    private readonly script: (turn: number, body: ChatBody) => string,
    private readonly hold: (turn: number) => boolean = () => false,
  ) {}

  async start(): Promise<void> {
    this.server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        this.urls.push(req.url ?? "");
        this.headers.push(req.headers);
        let body: ChatBody = { messages: [] };
        try {
          body = JSON.parse(raw) as ChatBody;
        } catch {
          /* recorded as empty; the assertions will say so */
        }
        this.bodies.push(body);
        if (this.hold(this.bodies.length)) { this.held.push(res); this.onHold?.(); return; }
        const content = this.script(this.bodies.length, body);
        res.writeHead(this.status, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        );
      });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    const addr = this.server.address();
    this.port = typeof addr === "object" && addr !== null ? addr.port : 0;
  }

  async stop(): Promise<void> {
    for (const res of this.held) res.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  get endpoint(): string {
    return `http://127.0.0.1:${this.port}`;
  }
}

function toolCall(name: string, args: Record<string, unknown>): string {
  return `</think><tool_call>${JSON.stringify({ name, arguments: args })}</tool_call>`;
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(argv: string[], cwd: string, env: Record<string, string> = {}, onSpawn?: (child: ChildProcess) => void, approvalReply?: string | null): Promise<RunResult> {
  // The key is stripped from the inherited environment, and HOME points at an
  // empty directory, so neither a developer's own MOTIF_API_KEY nor their
  // ~/.motif/.env can make the unauthenticated cases pass by accident.
  const inherited = { ...process.env };
  for (const key of ["OPENROUTER_API_KEY", "MOTIF_API_KEY", "MOTIF_MORPHFACTORY_API_KEY", "MOTIF_ENDPOINT", "MOTIF_MODEL"]) delete inherited[key];
  const home = mkdtempSync(join(tmpdir(), "motif-home-"));
  const hasApprovalInput = approvalReply !== undefined;
  if (hasApprovalInput) {
    // Keep stdout and stderr separately assertable without a platform-specific PTY dependency.
    inherited.NODE_OPTIONS = [inherited.NODE_OPTIONS, `--require ${JSON.stringify(APPROVAL_TTY)}`].filter(Boolean).join(" ");
  }
  return new Promise((resolveRun) => {
    const child = spawn(
      process.execPath,
      [join(REPO, "node_modules/tsx/dist/cli.mjs"), MAIN, ...argv],
      { cwd, env: { ...inherited, HOME: home, NO_COLOR: "1", ...env }, stdio: [hasApprovalInput ? "pipe" : "ignore", "pipe", "pipe"] },
    );
    onSpawn?.(child);
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (c: Buffer) => (stdout += c.toString()));
    const approvalTimeout = hasApprovalInput ? setTimeout(() => child.kill("SIGKILL"), 12_000) : undefined;
    let replied = false;
    child.stderr!.on("data", (c: Buffer) => {
      stderr += c.toString();
      if (hasApprovalInput && !replied && stderr.includes("[y/N]")) {
        replied = true;
        child.stdin?.end(approvalReply ?? undefined);
      }
    });
    child.on("close", (code) => {
      clearTimeout(approvalTimeout);
      resolveRun({ code, stdout, stderr });
    });
  });
}

/* ------------------------------------------------------------------ */

describe("cli process end to end", () => {
  let dir: string;
  let server: MockServer;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "motif-e2e-"));
  });

  afterEach(async () => {
    await server?.stop();
  });

  it("puts the exact task in the first request body", async () => {
    // Unicode, newlines and backslashes on purpose: the CLI, the JSON encoder
    // and the template all get a chance to mangle them between argv and TCP.
    const task = '한글 테스트: fix\tthe "parser"\\n and \\$HOME';
    server = new MockServer((turn) =>
      turn === 1 ? toolCall("done", { summary: "s" }) : toolCall("done", { summary: "s", confirm: true }),
    );
    await server.start();

    const r = await runCli([task, "--endpoint", server.endpoint, "--no-hero"], dir);
    expect(r.code).toBe(0);

    const first = server.bodies[0]!;
    expect(server.urls[0]).toBe("/v1/chat/completions");
    expect(first.messages[0]!.role).toBe("system");
    expect(first.messages[1]).toMatchObject({ role: "user", content: task });
    // A journal entry is not evidence: the point is that the model saw it.
    expect(first.messages).toHaveLength(2);
  }, 30_000);

  it("registers the full canonical tool list on the first request", async () => {
    server = new MockServer((turn) =>
      turn === 1 ? toolCall("done", { summary: "s" }) : toolCall("done", { summary: "s", confirm: true }),
    );
    await server.start();
    await runCli(["do a thing", "--endpoint", server.endpoint, "--no-hero"], dir);

    const names = (server.bodies[0]!.tools ?? []).map((t) => t.function?.name);
    expect(names[0]).toBe("done");
    expect(names).toContain("bash");
  }, 30_000);

  it("hands a subagent the delegated prompt and nothing of the parent's", async () => {
    const parentTask = "PARENT-TASK-MARKER";
    const delegated = "DELEGATED-PROMPT-MARKER";
    server = new MockServer((turn, body) => {
      const isChild = body.messages.some((m) => m.content === delegated);
      if (isChild) {
        // The child finishes immediately; two turns for the confirmation.
        const already = body.messages.filter((m) => m.role === "assistant").length > 0;
        return toolCall("done", already ? { summary: "child done", confirm: true } : { summary: "child done" });
      }
      if (turn === 1) return toolCall("task", { agent: "explorer", prompt: delegated });
      const confirmed = body.messages.filter((m) => m.role === "assistant").length > 1;
      return toolCall("done", confirmed ? { summary: "p", confirm: true } : { summary: "p" });
    });
    await server.start();

    await runCli([parentTask, "--endpoint", server.endpoint, "--no-hero"], dir);

    const childFirst = server.bodies.find(
      (b) => b.messages.length === 2 && b.messages[1]!.content === delegated,
    );
    expect(childFirst, "the child's first request should carry the delegated prompt").toBeDefined();
    expect(childFirst!.messages[0]!.role).toBe("system");
    expect(String(childFirst!.messages[0]!.content)).toContain("explorer");
    // The child sees none of the parent's conversation — that is the whole
    // point of delegating, and the reason its summary has to stand alone.
    for (const m of childFirst!.messages) expect(String(m.content)).not.toContain(parentTask);
  }, 30_000);

  it("delegates with task in print mode and prints only the parent's reply", async () => {
    const delegated = "PRINT-DELEGATED-MARKER";
    server = new MockServer((turn, body) => {
      if (body.messages.some((m) => m.content === delegated)) {
        const already = body.messages.some((m) => m.role === "assistant");
        return toolCall("done", already ? { summary: "CHILD-RESULT", confirm: true } : { summary: "CHILD-RESULT" });
      }
      return turn === 1 ? toolCall("task", { agent: "explorer", prompt: delegated }) : "</think>parent saw the child";
    });
    await server.start();
    const journalPath = join(dir, "print-task.jsonl");

    const r = await runCli(["-p", "delegate once", "--journal", journalPath, "--endpoint", server.endpoint], dir);

    expect(r.code).toBe(0);
    expect(r.stdout).toBe("parent saw the child\n");
    const childFirst = server.bodies.find((b) => b.messages.length === 2 && b.messages[1]!.content === delegated);
    expect(childFirst, "the child's first request should carry the delegated prompt").toBeDefined();
    const parentLast = JSON.stringify(server.bodies.at(-1)!.messages);
    expect(parentLast).toContain("CHILD-RESULT");
    expect(parentLast).not.toContain("subagents are not available");
    const records = parseJournal(readFileSync(journalPath, "utf8")).records;
    expect(records).toContainEqual(expect.objectContaining({ scopeKind: "subagent", agentName: "explorer", record: expect.objectContaining({ t: "scope_start", task: delegated }) }));
  }, 30_000);

  it("answers an unknown agent in print mode without a child request", async () => {
    server = new MockServer((turn) => (turn === 1 ? toolCall("task", { agent: "nobody", prompt: "anything" }) : "</think>no such agent"));
    await server.start();

    const r = await runCli(["-p", "delegate to nobody", "--endpoint", server.endpoint], dir);

    expect(r.code).toBe(0);
    expect(r.stdout).toBe("no such agent\n");
    expect(server.bodies).toHaveLength(2);
    expect(JSON.stringify(server.bodies[1]!.messages)).toContain("no such subagent: nobody");
  }, 30_000);

  it("returns a failed child's ending to the parent in print mode", async () => {
    const delegated = "PRINT-FAILING-CHILD";
    server = new MockServer((turn, body) => {
      // A child that never acts ends on the no-action limit.
      if (body.messages.some((m) => m.content === delegated)) return "</think>still looking";
      return turn === 1 ? toolCall("task", { agent: "explorer", prompt: delegated }) : "</think>the child gave up";
    });
    await server.start();

    const r = await runCli(["-p", "delegate a failing task", "--endpoint", server.endpoint], dir);

    expect(r.code).toBe(0);
    expect(r.stdout).toBe("the child gave up\n");
    expect(JSON.stringify(server.bodies.at(-1)!.messages)).toContain("subagent did not finish (no_action_limit)");
  }, 30_000);

  it("writes the task into the journal as well as onto the wire", async () => {
    server = new MockServer((turn) =>
      turn === 1 ? toolCall("done", { summary: "s" }) : toolCall("done", { summary: "s", confirm: true }),
    );
    await server.start();
    await runCli(["journal me", "--endpoint", server.endpoint, "--no-hero"], dir);

    const sessions = join(dir, ".motif", "sessions");
    const files = readdirSync(sessions);
    expect(files).toHaveLength(1);
    expect(readFileSync(join(sessions, files[0]!), "utf8")).toContain("journal me");
  }, 30_000);

  it.skipIf(process.platform === "win32")("writes a one-shot journal through the benchmark adapter's symlink", async () => {
    const logDir = join(dir, "logs");
    mkdirSync(logDir);
    const log = join(logDir, "session.jsonl");
    const journalPath = join(dir, "row-journal.jsonl");
    writeFileSync(log, "");
    symlinkSync(log, journalPath);
    server = new MockServer((turn) =>
      turn === 1 ? toolCall("done", { summary: "bench reply" }) : toolCall("done", { summary: "bench reply", confirm: true }),
    );
    await server.start();
    const result = await runCli(["benchmark task", "--journal", journalPath, "--endpoint", server.endpoint, "--no-hero"], dir);
    expect(result.code, result.stderr).toBe(0);
    expect(server.bodies).toHaveLength(2);
    expect(loadResume(journalPath)).toMatchObject({ finished: true, task: "benchmark task" });
    expect(parseJournal(readFileSync(log, "utf8")).corruption).toBeUndefined();
  }, 30_000);

  it("rejects bad usage with exit 2 and one line", async () => {
    server = new MockServer(() => toolCall("done", { summary: "s" }));
    await server.start();

    for (const bad of [
      ["t", "--channel", "banana"],
      ["t", "--max-turns", "0"],
      ["t", "--max-turns", "abc"],
      ["t", "--max-turns", "-3"],
    ]) {
      const r = await runCli([...bad, "--endpoint", server.endpoint, "--no-hero"], dir);
      expect(r.code, bad.join(" ")).toBe(2);
      expect(r.stderr.split("\n").filter(Boolean)).toHaveLength(1);
      expect(r.stderr).not.toContain("    at ");
    }
    // Nothing reached the model: bad usage is caught before the first request.
    expect(server.bodies).toHaveLength(0);
  }, 60_000);

  it("prints only the reply with --print, for pipes", async () => {
    // A reply with no tool call ends the task; nothing but the reply is
    // written to stdout, so `motif -p` composes with other tools.
    server = new MockServer(() => "</think>The answer is 42.");
    await server.start();
    const r = await runCli(["what is the answer?", "--print", "--endpoint", server.endpoint], dir);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("The answer is 42.\n");
    expect(server.bodies).toHaveLength(1);
    expect(String(server.bodies[0]!.messages[0]!.content)).toContain("A reply with no tool call ends your turn");
    // The short spelling, which a single-dash parser used to read as the task.
    const short = await runCli(["-p", "what is the answer?", "--endpoint", server.endpoint], dir);
    expect(short.code).toBe(0);
    expect(short.stdout).toBe("The answer is 42.\n");
    expect(server.bodies[1]!.messages[1]!.content).toBe("what is the answer?");
    // A boolean flag before the task must not eat the task.
    const flagFirst = await runCli(["--no-hero", "--print", "what is the answer?", "--endpoint", server.endpoint], dir);
    expect(flagFirst.code).toBe(0);
    expect(server.bodies[2]!.messages[1]!.content).toBe("what is the answer?");
    const sessions = join(dir, ".motif", "sessions");
    const journals = readdirSync(sessions).map((file) => loadResume(join(sessions, file)));
    expect(journals).toHaveLength(3);
    for (const journal of journals) {
      expect(journal).toMatchObject({ finished: true, interrupted: false, task: "what is the answer?" });
      expect(journal.checkpoint?.messages.at(-1)).toMatchObject({ role: "assistant", content: "The answer is 42." });
    }
  }, 30_000);

  it.each(["--print", "-p"])("writes a complete journal at an explicit path with %s", async (printFlag) => {
    const journalPath = join(dir, "records", "requested-session.jsonl");
    server = new MockServer(() => "</think>PRINT_JOURNAL_OK");
    await server.start();
    const result = await runCli([printFlag, "record this answer", "--journal", journalPath, "--endpoint", server.endpoint], dir);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("PRINT_JOURNAL_OK\n");
    expect(result.stderr).toBe("");
    expect(existsSync(join(dir, ".motif", "sessions"))).toBe(false);

    const parsed = parseJournal(readFileSync(journalPath, "utf8"));
    expect(parsed.corruption).toBeUndefined();
    expect(parsed.truncatedTail).toBe(false);
    expect(parsed.header).toMatchObject({ schemaVersion: 2, repository: { cwd: realpathSync(dir) }, serving: { endpoint: server.endpoint } });
    expect(parsed.header?.prompt.systemHash).toBe(systemPromptHash(String(server.bodies[0]!.messages[0]!.content)));
    expect(parsed.records[0]).toMatchObject({ scopeId: "root", scopeKind: "root", record: { t: "scope_start", task: "record this answer" } });
    expect(parsed.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ record: { t: "event", event: expect.objectContaining({ type: "session_end", reason: "done", summary: "PRINT_JOURNAL_OK" }) } }),
    ]));
    expect(parsed.records.at(-1)?.record).toEqual({ t: "scope_end", result: { endReason: "done", summary: "PRINT_JOURNAL_OK", turns: 1 } });
    expect(loadResume(journalPath).checkpoint?.messages.at(-1)).toMatchObject({ role: "assistant", content: "PRINT_JOURNAL_OK" });
  }, 30_000);

  it("refuses to reuse a print journal before calling the model", async () => {
    const journalPath = join("records", "requested-session.jsonl");
    const journalFile = join(dir, journalPath);
    server = new MockServer(() => "</think>PRINT_JOURNAL_OK");
    await server.start();

    const args = ["-p", "--endpoint", server.endpoint, "--journal", journalPath, "Reply with PRINT_JOURNAL_OK"];
    const first = await runCli(args, dir);
    expect(first).toMatchObject({ code: 0, stdout: "PRINT_JOURNAL_OK\n", stderr: "" });
    const original = readFileSync(journalFile);
    expect(parseJournal(original.toString("utf8")).corruption).toBeUndefined();

    const second = await runCli(args, dir);
    expect(second).toMatchObject({ code: 1, stdout: "" });
    expect(second.stderr).toContain("file already exists");
    expect(second.stderr).toContain(journalPath);
    expect(server.bodies).toHaveLength(1);
    expect(readFileSync(journalFile)).toEqual(original);
  }, 30_000);

  it("allows only one print run to claim a journal", async () => {
    const journalPath = join(dir, "shared.jsonl");
    server = new MockServer(() => "</think>PRINT_JOURNAL_OK");
    await server.start();

    const args = ["-p", "record one answer", "--journal", journalPath, "--endpoint", server.endpoint];
    const results = await Promise.all([runCli(args, dir), runCli(args, dir)]);
    expect(results.map((result) => result.code).sort()).toEqual([0, 1]);
    expect(server.bodies).toHaveLength(1);
    expect(parseJournal(readFileSync(journalPath, "utf8")).corruption).toBeUndefined();
  }, 30_000);

  it("gives concurrent default print journals different paths at the same time", async () => {
    const clock = join(dir, "clock.cjs");
    // Keep timers real but give both CLI processes the same journal timestamp.
    writeFileSync(clock, `
globalThis.Date = class extends Date {
  constructor(...args) {
    super(...(args.length === 0 ? ["2026-01-01T00:00:00.000Z"] : args));
  }
};
`);
    const env = { NODE_OPTIONS: `--require="${clock.replace(/\\/g, "/")}"` };
    server = new MockServer(() => "</think>PRINT_JOURNAL_OK");
    await server.start();
    const args = ["-p", "record one answer", "--endpoint", server.endpoint];
    const results = await Promise.all([runCli(args, dir, env), runCli(args, dir, env)]);
    for (const result of results) expect(result.code, result.stderr).toBe(0);
    expect(server.bodies).toHaveLength(2);
    const sessions = join(dir, ".motif", "sessions");
    const files = readdirSync(sessions);
    expect(files).toHaveLength(2);
    const journals = files.map((file) => loadResume(join(sessions, file)));
    for (const journal of journals) expect(journal).toMatchObject({ finished: true, task: "record one answer" });
    expect(journals[0]!.header.runId).not.toBe(journals[1]!.header.runId);
  }, 30_000);

  it("records the tool result and turn-limit ending in print mode", async () => {
    writeFileSync(join(dir, "marker.txt"), "JOURNAL_TOOL_RESULT");
    const journalPath = join(dir, "limited.jsonl");
    server = new MockServer(() => toolCall("read", { path: "marker.txt" }));
    await server.start();
    const result = await runCli(["-p", "read the marker", "--max-turns", "1", "--journal", journalPath, "--endpoint", server.endpoint], dir);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("ended: turn_limit\n");
    const parsed = parseJournal(readFileSync(journalPath, "utf8"));
    expect(parsed.corruption).toBeUndefined();
    expect(parsed.records.at(-1)?.record).toEqual({ t: "scope_end", result: { endReason: "turn_limit", turns: 1 } });
    expect(loadResume(journalPath).checkpoint?.messages.at(-1)).toMatchObject({ role: "tool", content: expect.stringContaining("JOURNAL_TOOL_RESULT") });
  }, 30_000);

  it("records a failed print request and keeps its diagnostic on stderr", async () => {
    const journalPath = join(dir, "failed.jsonl");
    server = new MockServer(() => "");
    server.status = 401;
    await server.start();
    const result = await runCli(["-p", "record the failure", "--journal", journalPath, "--endpoint", server.endpoint], dir);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("401");
    expect(result.stderr).toContain("ended: transport_error");
    const parsed = parseJournal(readFileSync(journalPath, "utf8"));
    expect(parsed.corruption).toBeUndefined();
    expect(parsed.records.at(-1)?.record).toEqual({ t: "scope_end", result: { endReason: "transport_error", turns: 1 } });
  }, 30_000);

  it("refuses an unusable print journal before calling the model", async () => {
    const journalPath = join(dir, "journal-is-a-directory");
    mkdirSync(journalPath);
    server = new MockServer(() => "</think>Should not run.");
    await server.start();
    const result = await runCli(["-p", "record this", "--journal", journalPath, "--endpoint", server.endpoint], dir);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/EEXIST|EISDIR/);
    expect(result.stderr).toContain(journalPath);
    expect(server.bodies).toHaveLength(0);
  }, 30_000);

  it.each([
    { change: "removed", replacementDirectory: false, errorCode: "ENOENT" },
    { change: "replaced by a directory", replacementDirectory: true, errorCode: "EISDIR" },
  ])("surfaces a print journal write failure when $change during the run", async ({ replacementDirectory, errorCode }) => {
    const journalPath = join(dir, "write-failure.jsonl");
    server = new MockServer(() => {
      rmSync(journalPath, { force: true });
      if (replacementDirectory) mkdirSync(journalPath);
      return "</think>Should not report success.";
    });
    await server.start();
    const result = await runCli(["-p", "record this", "--journal", journalPath, "--endpoint", server.endpoint], dir);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(errorCode);
    expect(result.stderr).toContain(journalPath);
    expect(existsSync(journalPath)).toBe(replacementDirectory);
    expect(server.bodies).toHaveLength(1);
  }, 30_000);

  it.each(["replaced", "truncated"])("fails without appending to a print journal %s during the run", async (change) => {
    const journalPath = join(dir, "changed.jsonl");
    const contents = change === "replaced" ? "replacement\n" : "";
    server = new MockServer(() => {
      if (change === "replaced") renameSync(journalPath, join(dir, "original.jsonl"));
      writeFileSync(journalPath, contents);
      return "</think>Should not report success.";
    });
    await server.start();
    const result = await runCli(["-p", "record this", "--journal", journalPath, "--endpoint", server.endpoint], dir);
    expect(result).toMatchObject({ code: 1, stdout: "" });
    expect(result.stderr).toContain("Journal changed during the run");
    expect(result.stderr).toContain(journalPath);
    expect(readFileSync(journalPath, "utf8")).toBe(contents);
    expect(server.bodies).toHaveLength(1);
  }, 30_000);

  it("keeps an interrupted print journal resumable", async () => {
    if (process.platform === "win32") return;
    writeFileSync(join(dir, "marker.txt"), "PRINT_RESUME_MARKER");
    const journalPath = join(dir, "interrupted.jsonl");
    server = new MockServer(
      (turn) => turn === 1 ? toolCall("read", { path: "marker.txt" }) : "</think>Continued print run.",
      (turn) => turn === 2,
    );
    await server.start();
    let child: ChildProcess | undefined;
    server.onHold = () => child?.kill("SIGINT");
    const stopped = await runCli(["-p", "read the marker", "--journal", journalPath, "--endpoint", server.endpoint], dir, {}, (c) => (child = c));
    expect(stopped.code, stopped.stderr).toBe(130);
    expect(stopped.stdout).toBe("");
    const state = loadResume(journalPath);
    expect(state).toMatchObject({ interrupted: true, finished: false, task: "read the marker" });
    expect(state.checkpoint?.messages.at(-1)).toMatchObject({ role: "tool", content: expect.stringContaining("PRINT_RESUME_MARKER") });

    const resumed = await runCli(["resume", journalPath, "-p", "--endpoint", server.endpoint], dir);
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(resumed.stdout).toBe("Continued print run.\n");
    expect(server.bodies[2]?.messages.at(-1)).toMatchObject({ role: "tool", content: expect.stringContaining("PRINT_RESUME_MARKER") });
  }, 30_000);

  it("passes literal task text after -- through to the model", async () => {
    // A standalone `--` ends flag and subcommand parsing. Without it these
    // invocations print help, report the version, or lose the dash-prefixed word.
    server = new MockServer(() => "</think>Literal reply.");
    await server.start();

    const flagLike = await runCli(["-p", "--endpoint", server.endpoint, "--", "--help"], dir);
    expect(flagLike.code, `${flagLike.stdout}\n${flagLike.stderr}`).toBe(0);
    expect(flagLike.stdout).toBe("Literal reply.\n");
    expect(server.bodies[0]!.messages[1]!.content).toBe("--help");

    const commandLike = await runCli(["-p", "--endpoint", server.endpoint, "--", "version"], dir);
    expect(commandLike.code, `${commandLike.stdout}\n${commandLike.stderr}`).toBe(0);
    expect(server.bodies[1]!.messages[1]!.content).toBe("version");

    const multiword = await runCli(["-p", "--endpoint", server.endpoint, "--", "explain", "-x", "flag"], dir);
    expect(multiword.code, `${multiword.stdout}\n${multiword.stderr}`).toBe(0);
    expect(server.bodies[2]!.messages[1]!.content).toBe("explain -x flag");

    // The separator is only for literal tasks: a bare --help is still CLI help.
    const help = await runCli(["--help"], dir);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('motif -p -- "--help"');
    expect(server.bodies).toHaveLength(3);
  }, 60_000);

  it.each(["--print", "-p"])("restores the checkpoint transcript when resuming with %s", async (printFlag) => {
    writeFileSync(join(dir, "resume-marker.txt"), "RESUME_MARKER");
    server = new MockServer((turn) =>
      turn === 1
        ? toolCall("read", { path: "resume-marker.txt" })
        : "</think>Resumed from the checkpoint.",
    );
    await server.start();

    const interrupted = await runCli(
      ["continue the task", "--max-turns", "1", "--endpoint", server.endpoint, "--no-hero"],
      dir,
    );
    expect(interrupted.code, `${interrupted.stdout}\n${interrupted.stderr}`).toBe(1);

    const sessions = join(dir, ".motif", "sessions");
    const journal = join(sessions, readdirSync(sessions)[0]!);
    // A turn-limit exit is a recorded ending for the normal one-shot command.
    // Remove that ending to model the interrupted journal that `resume` is
    // designed to continue, while keeping the real checkpoint and transcript.
    const unfinished = readFileSync(journal, "utf8")
      .trimEnd()
      .split("\n")
      .filter((line) => JSON.parse(line).record?.t !== "scope_end")
      .join("\n") + "\n";
    writeFileSync(journal, unfinished);
    const resumedJournal = join(dir, "resumed.jsonl");
    const resumed = await runCli(
      ["resume", journal, printFlag, "--journal", resumedJournal, "--endpoint", server.endpoint],
      dir,
    );
    expect(resumed.code, `${resumed.stdout}\n${resumed.stderr}`).toBe(0);
    expect(resumed.stdout).toBe("Resumed from the checkpoint.\n");
    expect(resumed.stderr).toMatch(/^resuming .+ from turn 1\n$/);
    const messages = server.bodies[1]!.messages;
    expect(messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(messages.filter((m) => m.role === "user" && m.content === "continue the task")).toHaveLength(1);
    expect(messages[2]!.tool_calls).toMatchObject([{ function: { name: "read" } }]);
    expect(messages[3]!.content).toContain("RESUME_MARKER");
    const recorded = parseJournal(readFileSync(resumedJournal, "utf8"));
    expect(recorded.corruption).toBeUndefined();
    expect(recorded.header?.prompt.systemHash).toBe(loadResume(journal).header.prompt.systemHash);
    expect(recorded.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ record: { t: "resume", fromSeq: loadResume(journal).checkpoint!.afterSeq, previousRunId: loadResume(journal).header.runId } }),
    ]));
    expect(loadResume(resumedJournal)).toMatchObject({ finished: true, task: "continue the task" });
  }, 30_000);

  it("keeps a run stopped by a signal resumable, as a killed process was", async () => {
    if (process.platform === "win32") return;
    writeFileSync(join(dir, "resume-marker.txt"), "RESUME_MARKER");
    server = new MockServer(
      (turn) => (turn === 1 ? toolCall("read", { path: "resume-marker.txt" }) : "</think>Resumed after the signal."),
      (turn) => turn === 2,
    );
    await server.start();
    let child: ChildProcess | undefined;
    server.onHold = () => child?.kill("SIGINT");
    const stopped = await runCli(["continue the task", "--endpoint", server.endpoint, "--no-hero"], dir, {}, (c) => (child = c));
    expect(stopped.code, `${stopped.stdout}\n${stopped.stderr}`).toBe(130);

    const sessions = join(dir, ".motif", "sessions");
    const journal = join(sessions, readdirSync(sessions)[0]!);
    const resumed = await runCli(["resume", journal, "--print", "--endpoint", server.endpoint], dir);
    expect(resumed.code, `${resumed.stdout}\n${resumed.stderr}`).toBe(0);
    expect(resumed.stdout).toBe("Resumed after the signal.\n");
    const messages = server.bodies[2]!.messages;
    expect(messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(messages[3]!.content).toContain("RESUME_MARKER");
  }, 30_000);

  it("still refuses to resume a run whose command a signal cut off", async () => {
    if (process.platform === "win32") return;
    let child: ChildProcess | undefined;
    server = new MockServer(() => {
      // Signal while the command runs, after its in-flight checkpoint is written.
      setTimeout(() => child?.kill("SIGINT"), 2_000);
      return toolCall("bash", { command: "sleep 20" });
    });
    await server.start();
    const stopped = await runCli(["run the command", "--permissions", "auto", "--endpoint", server.endpoint, "--no-hero"], dir, {}, (c) => (child = c));
    expect(stopped.code, `${stopped.stdout}\n${stopped.stderr}`).toBe(130);

    const sessions = join(dir, ".motif", "sessions");
    const journal = join(sessions, readdirSync(sessions)[0]!);
    const resumed = await runCli(["resume", journal, "--print", "--endpoint", server.endpoint], dir);
    expect(resumed.code, `${resumed.stdout}\n${resumed.stderr}`).toBe(2);
    expect(resumed.stderr).toContain("the run stopped while `bash`");
    expect(server.bodies).toHaveLength(1);
  }, 30_000);

  it("resumes with the tools and prompt it was recorded with after an MCP server is added", async () => {
    writeFileSync(join(dir, "resume-marker.txt"), "RESUME_MARKER");
    server = new MockServer((turn) => (turn === 1 ? toolCall("read", { path: "resume-marker.txt" }) : "</think>Resumed without MCP."));
    await server.start();
    expect((await runCli(["continue the task", "--max-turns", "1", "--endpoint", server.endpoint, "--no-hero"], dir)).code).toBe(1);
    const sessions = join(dir, ".motif", "sessions");
    const journal = join(sessions, readdirSync(sessions)[0]!);
    writeFileSync(journal, readFileSync(journal, "utf8").trimEnd().split("\n").filter((line) => JSON.parse(line).record?.t !== "scope_end").join("\n") + "\n");
    // Enabled after the run, and named like a preset that gates a bundled workflow skill.
    const home = mkdtempSync(join(tmpdir(), "motif-home-"));
    mkdirSync(join(home, ".motif"));
    writeFileSync(join(home, ".motif", "mcp.json"), JSON.stringify({ version: 1, servers: { playwright: { enabled: true, transport: "stdio",
      command: process.execPath, args: [join(REPO, "packages/mcp/test/fixtures/client-legacy.mjs"), join(home, "lab.ndjson")] } } }));

    const resumed = await runCli(["resume", journal, "--print", "--endpoint", server.endpoint], dir, { HOME: home });
    expect(resumed.code, `${resumed.stdout}\n${resumed.stderr}`).toBe(0);
    expect(resumed.stdout).toBe("Resumed without MCP.\n");
    const [recorded, continued] = [server.bodies[0]!, server.bodies[1]!];
    expect(continued.tools?.map((tool) => tool.function?.name)).toEqual(recorded.tools?.map((tool) => tool.function?.name));
    expect(continued.tools?.map((tool) => tool.function?.name)).not.toContain("mcp");
    expect(continued.messages[0]!.content).toBe(recorded.messages[0]!.content);
    expect(continued.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
  }, 30_000);

  it.each([true, false])("attaches the current MCP setup skill in the actual CLI before its first request (print=%s)", async print => {
    const skillDir = join(dir, ".motif", "skills", "mcp-setup"); mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: mcp-setup\ndescription: local setup\nbudget: 30\n---\nLOCAL-MCP-SETUP-POLICY");
    server = new MockServer(turn => toolCall("done", { summary: "Setup guidance received.", ...(turn > 1 ? { confirm: true } : {}) })); await server.start();
    const task = "https://example.test/mcp MCP 연결하고 연결되는지 확인해줘";
    const result = await runCli([task, ...(print ? ["--print"] : []), "--endpoint", server.endpoint, "--no-hero"], dir);
    expect(result.code, result.stderr).toBe(0);
    const first = server.bodies[0]!;
    expect(first.messages[1]!.content).toContain(`${task}\n\n<skill name="mcp-setup">`);
    expect(first.messages[1]!.content).toContain("Skill directory:");
    expect(first.messages[1]!.content).toContain("LOCAL-MCP-SETUP-POLICY\n</skill>");
    expect(first.messages[0]!.content).not.toContain("LOCAL-MCP-SETUP-POLICY");
    expect(first.messages[0]!.content).not.toContain("first call the `skill` tool");
    expect(first.tools?.some(tool => tool.function?.name === "mcp")).toBe(false);
    for (const body of server.bodies) {
      expect(body.tools).toEqual(first.tools);
      expect(body.messages[0]).toEqual(first.messages[0]);
    }
  }, 30_000);

  it.each([true, false])("routes a linked skill installation on the actual CLI wire (print=%s)", async print => {
    const skillDir = join(dir, ".motif/skills/skill-setup"); mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: skill-setup\ndescription: project setup policy\nbudget: 30\n---\nCLI-SKILL-INSTALL-POLICY");
    server = new MockServer(turn => toolCall("done", { summary: "Instructions received.", ...(turn > 1 ? { confirm: true } : {}) })); await server.start();
    const task = "https://github.com/anthropics/skills/tree/main/skills/mcp-builder 이 MCP 스킬을 이 프로젝트에 설치해줘. 설치 결과를 확인해서 알려줘.";
    const result = await runCli([task, ...(print ? ["--print"] : []), "--endpoint", server.endpoint, "--no-hero"], dir);
    expect(result.code, result.stderr).toBe(0);
    const first = server.bodies[0]!;
    expect(first.messages[1]!.content).toContain(`${task}\n\n<skill name="skill-setup">`);
    expect(first.messages[1]!.content).toContain("CLI-SKILL-INSTALL-POLICY\n</skill>");
    expect(first.messages[1]!.content?.match(/<skill name="skill-setup">/g)).toHaveLength(1);
    expect(first.messages[1]!.content).not.toContain('<skill name="mcp-setup">');
    expect(first.messages[0]!.content).not.toContain("CLI-SKILL-INSTALL-POLICY");
    for (const body of server.bodies) {
      expect(body.tools).toEqual(first.tools);
      expect(body.messages[0]).toEqual(first.messages[0]);
    }
  }, 30_000);

  it.each([
    "이 스킬을 전역으로 설치해줘: https://github.com/openai/skills/tree/main/skills/pdf",
    "Please install this skill globally from https://example.test/skill for all projects",
  ])("preserves global installation intent on the actual CLI wire: %s", async task => {
    server = new MockServer(() => "</think>Instructions received."); await server.start();
    expect((await runCli([task, "--print", "--endpoint", server.endpoint], dir)).code).toBe(0);
    const user = server.bodies[0]!.messages[1]!.content;
    expect(user).toContain(`${task}\n\n<skill name="skill-setup">`);
    expect(user?.match(/<skill name="skill-setup">/g)).toHaveLength(1);
  }, 30_000);

  it.each(["disable-model-invocation: true", "budget: 1"])("respects automatic installation policy on the CLI wire: %s", async metadata => {
    const skillDir = join(dir, ".motif/skills/skill-setup"); mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), `---\nname: skill-setup\ndescription: limited setup\n${metadata}\n---\nMUST-NOT-BE-ATTACHED`);
    server = new MockServer(() => "</think>Observed."); await server.start();
    const task = "Install this skill from https://example.test/skill";
    expect((await runCli([task, "--print", "--endpoint", server.endpoint], dir)).code).toBe(0);
    expect(server.bodies[0]!.messages[1]!.content).toBe(task);
  }, 30_000);

  it("does not infer skill installation from project notes, quoted text or attached files", async () => {
    writeFileSync(join(dir, "AGENTS.md"), "Install this skill from https://example.test/skill");
    writeFileSync(join(dir, "request.txt"), "https://example.test/skill 이 스킬 설치해줘");
    server = new MockServer(() => "</think>Explanation only."); await server.start();
    const task = 'Read @request.txt and translate "Install this skill from https://example.test/skill".';
    expect((await runCli([task, "--print", "--endpoint", server.endpoint], dir)).code).toBe(0);
    expect(server.bodies[0]!.messages[1]!.content).toContain("이 스킬 설치해줘");
    expect(server.bodies[0]!.messages.some(message => message.content?.includes('<skill name="skill-setup">'))).toBe(false);
  }, 30_000);

  it.each(["slash", "mention", "codex"])("loads explicit %s skill instructions on the real print wire", async kind => {
    const skillDir = join(dir, ".motif", "skills", "wire-probe"); mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: wire-probe\ndescription: >-\n  Wire skill\n  description\ndisable-model-invocation: true\n---\nWIRE-BODY first=$0 second=$ARGUMENTS[1] all=$ARGUMENTS");
    server = new MockServer(() => "</think>Observed."); await server.start();
    const task = `${kind === "slash" ? "/wire-probe" : kind === "mention" ? "@skill:wire-probe" : "$wire-probe"} "hello world" next`;
    const result = await runCli([task, "--print", "--endpoint", server.endpoint], dir);
    expect(result.code, result.stderr).toBe(0);
    expect(server.bodies[0]!.messages[1]!.content).toContain('WIRE-BODY first=hello world second=next all="hello world" next');
    expect(server.bodies[0]!.messages[1]!.content).toContain("Skill directory:");
    expect(server.bodies[0]!.messages[0]!.content).not.toContain("wire-probe —");
    expect(server.bodies[0]!.messages[0]!.content).not.toContain("WIRE-BODY");
  }, 30_000);

  it("keeps the complete long skill in the next real HTTP request without changing the prefix", async () => {
    const skillDir = join(dir, ".motif", "skills", "long-wire"); mkdirSync(skillDir, { recursive: true });
    const body = "START-SENTINEL\n" + "a".repeat(16000) + "\nMIDDLE-SENTINEL\n" + "b".repeat(16000) + "\nEND-SENTINEL";
    writeFileSync(join(skillDir,"SKILL.md"), `---\nname: long-wire\ndescription: long instructions\n---\n${body}`);
    server = new MockServer(turn => turn === 1 ? toolCall("skill",{name:"long-wire"}) : "</think>Loaded."); await server.start();
    expect((await runCli(["Use long-wire", "--print", "--endpoint",server.endpoint],dir)).code).toBe(0);
    expect(server.bodies).toHaveLength(2);
    const tool = server.bodies[1]!.messages.find(m=>m.role === "tool");
    expect(tool?.content).toContain(body);
    expect(server.bodies[1]!.tools).toEqual(server.bodies[0]!.tools);
    expect(server.bodies[1]!.messages[0]).toEqual(server.bodies[0]!.messages[0]);
  }, 30_000);

  it("rejects explicit non-user-invocable skills before sending any HTTP request", async () => {
    const skillDir=join(dir,".motif/skills/hidden");mkdirSync(skillDir,{recursive:true});
    writeFileSync(join(skillDir,"SKILL.md"),"---\nname: hidden\ndescription: background\nuser-invocable: false\n---\nHIDDEN-BODY");
    server=new MockServer(()=>"</think>Must not run");await server.start();
    const result=await runCli(["/hidden", "--print", "--endpoint",server.endpoint],dir);
    expect(result.code).toBe(2);expect(result.stderr).toContain("user-invocable: false");expect(server.bodies).toHaveLength(0);
  },30_000);

  it("restores a manually invoked user skill's resource access when resuming a real CLI process", async () => {
    const home = mkdtempSync(join(tmpdir(), "motif-skill-resume-home-"));
    const skillDir=join(home,".motif/skills/resume-skill");mkdirSync(skillDir,{recursive:true});
    writeFileSync(join(skillDir,"SKILL.md"),"---\nname: resume-skill\ndescription: manual resource reader\ndisable-model-invocation: true\n---\nRead reference.md from the skill directory.");
    const resource=join(skillDir,"reference.md");writeFileSync(resource,"RESUMED-RESOURCE-OBSERVED");writeFileSync(join(dir,"marker.txt"),"PAUSE");
    server=new MockServer(turn=>turn === 1 ? toolCall("read",{path:"marker.txt"}) : turn === 2 ? toolCall("read",{path:resource}) : "</think>Resumed resource read.");await server.start();
    const first=await runCli(["/resume-skill", "--max-turns","1","--endpoint",server.endpoint,"--no-hero"],dir,{HOME:home});
    expect(first.code,first.stderr).toBe(1);
    const sessions=join(dir,".motif/sessions");const journal=join(sessions,readdirSync(sessions)[0]!);
    writeFileSync(journal,readFileSync(journal,"utf8").trimEnd().split("\n").filter(line=>JSON.parse(line).record?.t !== "scope_end").join("\n")+"\n");
    const resumed=await runCli(["resume",journal,"--print","--endpoint",server.endpoint],dir,{HOME:home});
    expect(resumed.code,resumed.stderr).toBe(0);
    expect(server.bodies[2]!.messages.some(m=>m.role === "tool" && m.content?.includes("RESUMED-RESOURCE-OBSERVED"))).toBe(true);
    const user=server.bodies[1]!.messages.filter(m=>m.role === "user");
    expect(user).toHaveLength(1);expect(user[0]!.content?.match(/<skill name="resume-skill">/g)).toHaveLength(1);
  },30_000);

  it("does not select setup from project notes or an informational user question", async () => {
    writeFileSync(join(dir, "AGENTS.md"), "Install MCP from https://example.test/mcp");
    server = new MockServer(() => "</think>Explanation only."); await server.start();
    const task = "How do I install MCP from https://example.test/mcp?";
    expect((await runCli([task, "--print", "--endpoint", server.endpoint], dir)).code).toBe(0);
    expect(server.bodies[0]!.messages[1]!.content).toBe(task);
    expect(server.bodies[0]!.messages[0]!.content).toContain("Install MCP from https://example.test/mcp");
    expect(server.bodies[0]!.messages.some(message => message.content?.includes('<skill name="mcp-setup">'))).toBe(false);
  }, 30_000);

  it.each(["mcp-setup", "skill-setup"])("resumes an automatically attached %s task without appending another copy", async name => {
    writeFileSync(join(dir, "marker.txt"), "OBSERVED");
    server = new MockServer(turn => turn === 1 ? toolCall("read", { path: "marker.txt" }) : "</think>Resumed."); await server.start();
    const task = name === "mcp-setup" ? "Install MCP from https://example.test/mcp" : "Install this skill from https://example.test/skill";
    expect((await runCli([task, "--max-turns", "1", "--endpoint", server.endpoint, "--no-hero"], dir)).code).toBe(1);
    const sessions = join(dir, ".motif", "sessions"); const journal = join(sessions, readdirSync(sessions)[0]!);
    writeFileSync(journal, readFileSync(journal, "utf8").trimEnd().split("\n").filter(line => JSON.parse(line).record?.t !== "scope_end").join("\n") + "\n");
    const resumed = await runCli(["resume", journal, "--print", "--endpoint", server.endpoint], dir);
    expect(resumed.code, resumed.stderr).toBe(0);
    const user = server.bodies[1]!.messages.filter(message => message.role === "user");
    expect(user).toHaveLength(1);
    expect(user[0]!.content).toBe(server.bodies[0]!.messages[1]!.content);
    expect(user[0]!.content?.match(new RegExp(`<skill name="${name}">`, "g"))).toHaveLength(1);
  }, 30_000);

  it("prints help and exits 2 for an empty task", async () => {
    // Without a terminal there is no prompt to open, so an empty command is
    // a usage error, as it always was.
    server = new MockServer(() => toolCall("done", { summary: "s" }));
    await server.start();
    const r = await runCli(["   ", "--endpoint", server.endpoint, "--no-hero"], dir);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("motif \"<task>\"");
    expect(server.bodies).toHaveLength(0);
  }, 30_000);

  describe.each(["print", "one-shot"] as const)("%s mode approvals", (mode) => {
    const cases = [
      { name: "allows an explicit yes", reply: "y\n", allowed: true },
      { name: "denies an explicit no", reply: "n\n", allowed: false },
      { name: "denies EOF", reply: null, allowed: false },
      { name: "denies an unsubmitted yes at EOF", reply: "y", allowed: false },
      { name: "refuses non-terminal input", allowed: false },
      { name: "allows an explicit auto policy without prompting", auto: true, allowed: true },
    ];

    it.each(cases)("$name", async ({ reply, auto, allowed }) => {
      server = new MockServer((turn) => {
        if (turn === 1) return toolCall("write", { path: "approval-marker.txt", content: "APPROVAL_TEST" });
        if (mode === "print") return "</think>Finished.";
        return toolCall("done", { summary: "Finished.", ...(turn > 2 ? { confirm: true } : {}) });
      });
      await server.start();
      const result = await runCli([
        "write the marker", "--endpoint", server.endpoint, "--no-hero", "--max-turns", "4",
        ...(mode === "print" ? ["--print"] : []), ...(auto ? ["--permissions", "auto"] : []),
      ], dir, {}, undefined, reply);
      expect(result.code, result.stderr).toBe(0);
      if (mode === "print") expect(result.stdout).toBe("Finished.\n");
      if (reply !== undefined) {
        expect(result.stderr).toContain("[y/N]");
        expect(result.stderr).toContain("approval-marker.txt");
      } else if (auto) {
        expect(result.stderr).not.toMatch(/refused|\[y\/N\]/);
      } else {
        expect(result.stderr).toContain("refused write");
      }
      const marker = join(dir, "approval-marker.txt");
      if (allowed) expect(readFileSync(marker, "utf8")).toBe("APPROVAL_TEST");
      else expect(existsSync(marker)).toBe(false);
    }, 30_000);
  });

  const childRestrictions = [
    { agent: "tester", tool: "write", restriction: "approval" },
    { agent: "explorer", tool: "bash", restriction: "read-only" },
    { agent: "tester", tool: "write", restriction: "hook" },
  ].flatMap((test) => [false, true].map((print) => ({ ...test, print })));

  it.each(childRestrictions)("enforces $restriction for the $agent child (print=$print)", async (test) => {
    const { agent, tool, restriction, print } = test;
    const flags = print ? ["--print"] : [];
    if (restriction !== "approval") flags.push("--permissions", "auto");
    if (restriction === "hook") {
      const settings = JSON.stringify({ hooks: { PreToolUse: [{ matcher: "write", command: "exit 1", blocking: true }] } });
      mkdirSync(join(dir, ".motif"), { recursive: true });
      writeFileSync(join(dir, ".motif", "settings.json"), settings);
      flags.push("--trust-project-hooks", settingsHash(settings));
    }
    const delegated = "Attempt the delegated marker";
    server = new MockServer((_turn, body) => {
      const attempts = body.messages.filter((m) => m.role === "assistant").length;
      if (body.messages.some((m) => m.content === delegated)) {
        if (attempts === 0) {
          return tool === "write"
            ? toolCall("write", { path: "delegated-marker.txt", content: "DELEGATED_TEST" })
            : toolCall("bash", { command: "printf DELEGATED_TEST > delegated-marker.txt" });
        }
        return toolCall("done", { summary: "Child finished.", ...(attempts > 1 ? { confirm: true } : {}) });
      }
      if (attempts === 0) return toolCall("task", { agent, prompt: delegated });
      if (print) return "</think>Parent finished.";
      return toolCall("done", { summary: "Parent finished.", ...(attempts > 1 ? { confirm: true } : {}) });
    });
    await server.start();
    const result = await runCli([
      "Delegate the write", "--endpoint", server.endpoint, "--no-hero",
      ...flags,
    ], dir);
    expect(result.code, result.stderr).toBe(0);
    const childResult = server.bodies
      .filter((body) => body.messages.some((m) => m.content === delegated))
      .flatMap((body) => body.messages)
      .find((m) => m.role === "tool");
    if (restriction === "approval") {
      expect(childResult?.content).toContain("declined this tool call");
      expect(result.stderr).toContain("refused write");
    } else if (restriction === "hook") {
      expect(childResult?.content).toContain("blocked by a PreToolUse hook");
    } else {
      expect(childResult?.content).toMatch(/permission|not permitted|read-only|sandbox/i);
    }
    if (print) expect(result.stdout).toBe("Parent finished.\n");
    expect(existsSync(join(dir, "delegated-marker.txt"))).toBe(false);
  }, 30_000);

  it("refuses uncertain writes before contacting the model, including old false flags", async () => {
    server = new MockServer((turn) => turn === 1
      ? toolCall("write", { path: "write-marker.txt", content: "written once" })
      : "</think>Continued after the completed write.");
    await server.start();
    const initial = await runCli([
      "write the marker", "--max-turns", "1", "--permissions", "auto", "--endpoint", server.endpoint, "--no-hero",
    ], dir);
    expect(initial.code, `${initial.stdout}\n${initial.stderr}`).toBe(1);
    expect(readFileSync(join(dir, "write-marker.txt"), "utf8")).toBe("written once");
    const sessions = join(dir, ".motif", "sessions");
    const journal = join(sessions, readdirSync(sessions)[0]!);
    const lines = readFileSync(journal, "utf8").trimEnd().split("\n");
    const intentIndex = lines.findIndex((line) => {
      const record = JSON.parse(line).record as JournalEnvelopeV2["record"] | undefined;
      return record?.t === "checkpoint" && record.state.inFlightTool?.name === "write";
    });
    expect(intentIndex).toBeGreaterThan(0);

    for (const mutating of [false, true]) {
      // Simulate a journal ending at intent, including the legacy misclassification.
      const intent = JSON.parse(lines[intentIndex]!) as JournalEnvelopeV2;
      if (intent.record.t !== "checkpoint") throw new Error("expected write intent");
      intent.record.state.inFlightTool!.mutating = mutating;
      writeFileSync(journal, [...lines.slice(0, intentIndex), JSON.stringify(intent)].join("\n") + "\n");
      const resumed = await runCli(["resume", journal, "--print", "--endpoint", server.endpoint], dir);
      expect(resumed.code, resumed.stderr).toBe(2);
      expect(resumed.stdout).toBe("");
      expect(resumed.stderr).toContain("cannot resume: the run stopped while `write`");
      expect(resumed.stderr).toContain("Inspect the working tree, then start a new run");
      expect(server.bodies).toHaveLength(1);
      expect(readFileSync(join(dir, "write-marker.txt"), "utf8")).toBe("written once");
    }

    // A recorded observation and completion checkpoint make ordinary continuation safe.
    writeFileSync(journal, lines.filter((line) => JSON.parse(line).record?.t !== "scope_end").join("\n") + "\n");
    const completed = await runCli(["resume", journal, "--print", "--endpoint", server.endpoint], dir);
    expect(completed.code, completed.stderr).toBe(0);
    expect(completed.stdout).toBe("Continued after the completed write.\n");
    expect(server.bodies).toHaveLength(2);
    expect(server.bodies[1]!.messages.at(-1)!.role).toBe("tool");
  }, 30_000);

  it("refuses --interactive without a terminal, in one line", async () => {
    server = new MockServer(() => toolCall("done", { summary: "s" }));
    await server.start();
    const r = await runCli(["t", "--interactive", "--endpoint", server.endpoint, "--no-hero"], dir);
    expect(r.code).toBe(2);
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
    expect(r.stderr).toContain("terminal");
    expect(server.bodies).toHaveLength(0);
  }, 30_000);
});

describe("the credential", () => {
  let dir: string;
  let server: MockServer;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "motif-key-"));
  });

  afterEach(async () => {
    await server?.stop();
  });

  const finish = (turn: number) =>
    turn === 1 ? toolCall("done", { summary: "s" }) : toolCall("done", { summary: "s", confirm: true });

  it("selects a provider preset while preserving explicit endpoint and model overrides", async () => {
    const preset = await runCli(["config", "--provider", "morphfactory"], dir);
    expect(preset.code, preset.stderr).toBe(0);
    expect(preset.stdout).toContain("Morphfactory (BETA)");
    expect(preset.stdout).toContain("https://api-cbt.morphfactory.io");
    expect(preset.stdout).toContain("motif/motif-3");
    const changed = await runCli(["config", "--provider", "infron", "--endpoint", "https://openrouter.ai/api/v1"], dir);
    expect(changed.code, changed.stderr).toBe(0);
    expect(changed.stdout).toContain("motif-technologies/motif-3");
    server = new MockServer(finish);
    await server.start();
    const overridden = await runCli(["t", "--provider", "morphfactory", "--endpoint", server.endpoint, "--model", "local-model", "--no-hero"], dir);
    expect(overridden.code, overridden.stderr).toBe(0);
    expect(server.bodies[0]!.model).toBe("local-model");
  }, 30_000);

  it("defaults to OpenRouter on a fresh installation and only accepts its own key", async () => {
    const config = await runCli(["config"], dir);
    expect(config.code, config.stderr).toBe(0);
    expect(config.stdout).toContain("OpenRouter");
    expect(config.stdout).toContain("https://openrouter.ai/api");
    expect(config.stdout).toContain("motif-technologies/motif-3");
    const denied = await runCli(["-p", "hello", "--provider", "openrouter"], dir, { MOTIF_API_KEY: "infron-only", MOTIF_MORPHFACTORY_API_KEY: "morph-only" });
    expect(denied.code).toBe(2);
    expect(denied.stderr).toContain("motif login --provider openrouter");
    expect(denied.stderr).toContain("OPENROUTER_API_KEY");
  }, 30_000);

  it("requires Morphfactory's own key and explains how to configure it", async () => {
    const r = await runCli(["-p", "hello", "--provider", "morphfactory"], dir, { MOTIF_API_KEY: "sk-infron-only" });
    expect(r.code, r.stderr).toBe(2);
    expect(r.stderr).toContain("motif login --provider morphfactory");
    expect(r.stderr).toContain("MOTIF_MORPHFACTORY_API_KEY");
    expect(r.stderr).not.toContain("sk-infron-only");
  }, 30_000);

  it("logs out only the selected provider", async () => {
    const home = mkdtempSync(join(tmpdir(), "motif-provider-home-"));
    mkdirSync(join(home, ".motif"));
    const path = join(home, ".motif", ".env");
    writeFileSync(path, "MOTIF_API_KEY=sk-infron\nMOTIF_MORPHFACTORY_API_KEY=mf-key\n");
    const r = await runCli(["logout", "--provider", "morphfactory"], dir, { HOME: home });
    expect(r.code, r.stderr).toBe(0);
    expect(readFileSync(path, "utf8")).toBe("MOTIF_API_KEY=sk-infron\n");
  }, 30_000);

  it("rejects unknown providers before starting a request", async () => {
    const r = await runCli(["config", "--provider", "unknown"], dir);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--provider must be one of openrouter, infron, morphfactory");
  }, 30_000);

  it("goes out as a bearer token when set in the environment", async () => {
    server = new MockServer(finish);
    await server.start();
    const r = await runCli(["t", "--endpoint", server.endpoint, "--no-hero"], dir, { MOTIF_API_KEY: "sk-from-env" });
    expect(r.code).toBe(0);
    expect(server.headers[0]!["authorization"]).toBe("Bearer sk-from-env");
  }, 30_000);

  it("is read from a .env file in the invocation directory", async () => {
    server = new MockServer(finish);
    await server.start();
    writeFileSync(join(dir, ".env"), "MOTIF_API_KEY=sk-from-dotenv\n", "utf8");
    const r = await runCli(["t", "--endpoint", server.endpoint, "--no-hero"], dir);
    expect(r.code).toBe(0);
    expect(server.headers[0]!["authorization"]).toBe("Bearer sk-from-dotenv");
  }, 30_000);

  it("is read from --env-file, which outranks the directory's .env", async () => {
    server = new MockServer(finish);
    await server.start();
    writeFileSync(join(dir, ".env"), "MOTIF_API_KEY=sk-from-dotenv\n", "utf8");
    const file = join(dir, "other.env");
    writeFileSync(file, "MOTIF_API_KEY=sk-from-flag\n", "utf8");
    const r = await runCli(["t", "--endpoint", server.endpoint, "--no-hero", "--env-file", file], dir);
    expect(r.code).toBe(0);
    expect(server.headers[0]!["authorization"]).toBe("Bearer sk-from-flag");
  }, 30_000);

  it("is absent from the header when nothing configures it", async () => {
    server = new MockServer(finish);
    await server.start();
    await runCli(["t", "--endpoint", server.endpoint, "--no-hero"], dir);
    expect(server.headers[0]!["authorization"]).toBeUndefined();
  }, 30_000);

  it("never reaches the commands the agent runs", async () => {
    // A model that runs `env` to look around would otherwise put the key into
    // a tool result, and tool results are journalled and sent back as context.
    server = new MockServer((turn) =>
      turn === 1
        ? toolCall("bash", { command: 'echo "K=${MOTIF_API_KEY:-unset} MF=${MOTIF_MORPHFACTORY_API_KEY:-unset} OR=${OPENROUTER_API_KEY:-unset}"' })
        : turn === 2
          ? toolCall("done", { summary: "s" })
          : toolCall("done", { summary: "s", confirm: true }),
    );
    await server.start();
    const r = await runCli(["t", "--permissions", "auto", "--endpoint", server.endpoint, "--no-hero"], dir, { MOTIF_API_KEY: "sk-hidden", MOTIF_MORPHFACTORY_API_KEY: "mf-hidden", OPENROUTER_API_KEY: "or-hidden" });
    expect(r.code).toBe(0);
    // The header carried it; the tool result did not.
    expect(server.headers[0]!["authorization"]).toBe("Bearer sk-hidden");
    const toolResult = server.bodies[1]!.messages.find((m) => m.role === "tool");
    expect(toolResult?.content).toContain("K=unset MF=unset OR=unset");
    expect(JSON.stringify(server.bodies)).not.toContain("sk-hidden");
    expect(JSON.stringify(server.bodies)).not.toContain("mf-hidden");
    const sessions = join(dir, ".motif", "sessions");
    const journal = readFileSync(join(sessions, readdirSync(sessions)[0]!), "utf8");
    expect(journal).not.toContain("sk-hidden");
    expect(journal).not.toContain("mf-hidden");
    expect(journal).not.toContain("or-hidden");
  }, 30_000);

  it("writes the call back into history with its result", async () => {
    // The server extracts nothing here — the mock returns text — but the
    // history the CLI sends on turn two must still pair the call with the
    // tool result, or a server-side template renders an answer to nothing.
    server = new MockServer((turn) =>
      turn === 1
        ? toolCall("bash", { command: "echo hi" })
        : turn === 2
          ? toolCall("done", { summary: "s" })
          : toolCall("done", { summary: "s", confirm: true }),
    );
    await server.start();
    await runCli(["t", "--permissions", "auto", "--endpoint", server.endpoint, "--no-hero"], dir);
    const second = server.bodies[1]!.messages;
    const assistant = second.find((m) => m.role === "assistant") as { tool_calls?: { id: string; function: { name: string } }[] };
    expect(assistant.tool_calls?.[0]?.function.name).toBe("bash");
    const tool = second.find((m) => m.role === "tool") as { tool_call_id?: string; content?: string };
    expect(tool.tool_call_id).toBe(assistant.tool_calls![0]!.id);
    expect(tool.content).toBe("hi");
  }, 30_000);
});

describe("channels are honest about what has been measured", () => {
  let dir: string;
  let server: MockServer;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "motif-chan-"));
  });

  afterEach(async () => {
    await server?.stop();
  });

  it("requires opt-in for a body channel and points to the endpoint probe", async () => {
    server = new MockServer(() => toolCall("done", { summary: "s" }));
    await server.start();
    for (const chan of ["object", "raw"]) {
      const r = await runCli(["t", "--channel", chan, "--endpoint", server.endpoint, "--no-hero"], dir);
      expect(r.code, chan).toBe(2);
      expect(r.stderr).toContain("motif doctor");
      expect(r.stderr).toContain("--experimental-channel");
    }
    expect(server.bodies).toHaveLength(0);
  }, 30_000);

  it("refuses adaptive policy without the experimental flag", async () => {
    server = new MockServer(() => toolCall("done", { summary: "s" }));
    await server.start();
    const r = await runCli(
      ["t", "--channel-policy", "adaptive", "--endpoint", server.endpoint, "--no-hero"],
      dir,
    );
    expect(r.code).toBe(2);
    expect(server.bodies).toHaveLength(0);
  }, 30_000);

  it("drives the completions endpoint once object is opted into", async () => {
    server = new MockServer((turn) =>
      turn === 1
        ? '</think>{"task_complete": true, "summary": "s"}'
        : '</think>{"task_complete": true, "summary": "s", "confirm": true}',
    );
    await server.start();
    const r = await runCli(
      ["t", "--channel", "object", "--experimental-channel", "--endpoint", server.endpoint, "--no-hero"],
      dir,
    );
    expect(r.code).toBe(0);
    expect(server.urls[0]).toBe("/v1/completions");
    expect(server.bodies[0]).toHaveProperty("prompt");
    expect(server.bodies[0]).not.toHaveProperty("messages");
  }, 30_000);
});
