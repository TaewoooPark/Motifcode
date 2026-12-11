/**
 * Tool execution.
 *
 * The eight frozen tools, made real, behind two boundaries the model cannot
 * argue with: every call has already passed its registered schema, and every
 * call is checked against the agent's execution policy before anything runs.
 *
 * `bash` is stateless: a fresh subshell per call, no directory or environment
 * carried between them. That is the shape SWE-bench Verified 76.2 was scored
 * in, and it is cache-friendly and easy to reason about.
 *
 * `term` is stateful: one long-lived shell that keeps its working directory,
 * its environment and any program running inside it. It is a pipe, not a
 * pseudo-terminal, and the tool description says so — a full-screen program
 * will not render, and advertising otherwise sends the model into an
 * interaction that cannot work.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { toolEnvironment, type Executor, type ToolResult, type ToolInvocation } from "@motifcode/core";
import { runHooks, runShell, wasBlocked, type HookConfig, type HookEvent } from "@motifcode/hooks";
import type { SkillRegistry } from "@motifcode/skills";
import { approve, fullPolicy, type ExecutionPolicy } from "./policy.js";
import { detectSandbox, makeScratch } from "./sandbox.js";

/**
 * What a delegated run reports back.
 *
 * Structured rather than a bare string because a child that hit its turn limit,
 * lost the server or was aborted has *also* produced text, and folding that into
 * a plain summary makes an abandoned subtask read to the parent as a finished
 * one. `ok` is true only when the child actually called `done`.
 */
export interface SubagentOutcome {
  ok: boolean;
  /** The child's `AgentResult.endReason`. */
  reason: string;
  summary?: string;
  runId: string;
}

export interface ExecutorOptions {
  cwd: string;
  hooks?: HookConfig;
  skills?: SkillRegistry;
  /**
   * What this agent may do.
   *
   * Defaults to full access for the root session, which owns the working
   * directory it was pointed at. Subagents get a narrower one.
   */
  policy?: ExecutionPolicy;
  /** Runs a subagent; supplied by the CLI so this module stays loop-agnostic. The call id lets it report progress against the parent's cell. */
  runAgent?: (agent: string, prompt: string, callId?: string) => Promise<SubagentOutcome>;
  /** Called for MCP proxy calls. Absent means no servers are connected. */
  callMcp?: (server: string, method: string, args: unknown, signal?: AbortSignal, observe?: () => Promise<ToolResult>) => Promise<string | ToolResult>;
  onHook?: (event: HookEvent, label: string, ok: boolean) => void;
  /** Limit for a command the model runs without its own `timeout_s`; 120 s when absent. */
  timeoutMs?: number;
  /**
   * Asked before a tool that changes the world runs — bash, write, a patch,
   * the terminal, an MCP call. Absent, everything runs. The interactive
   * session supplies one that puts the question to the person; a denial goes
   * back to the model as a result it can act on, not as an error.
   */
  confirm?: (call: ToolInvocation) => Promise<"allow" | "deny">;
}

/** The tools a confirmation gate applies to. Reading and delegating are not among them. */
export const CONFIRMED_TOOLS: ReadonlySet<string> = new Set(["bash", "write", "apply_patch", "term", "mcp"]);

/**
 * Read an argument the validator has already checked.
 *
 * No coercion. `String(v)` used to turn a number into a plausible command and
 * `Number(v)` used to turn `"abc"` into a NaN timeout, both of which produced a
 * call the model never made. Every invocation reaching this module carries the
 * `validated` marker, so a missing or wrong-typed value here is a harness bug
 * rather than model output.
 */
function str(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  return typeof v === "string" ? v : "";
}

function num(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/* ------------------------------------------------------------------ */

/** Control keys in tmux notation, as Terminus 2 specifies them. */
const CONTROL_KEY = /^C-([a-z])$/;

/**
 * Split keystrokes into literal text and control keys.
 *
 * A blanket `replace(/C-([a-z])/g, ...)` rewrote the notation anywhere it
 * appeared, so `echo "press C-c to quit"` sent an actual interrupt instead of
 * printing the sentence. Control notation is only a control key when it stands
 * alone as a token.
 */
export function encodeKeystrokes(input: string): string {
  if (input === "") return "";
  return input
    .split(/(\s+)/)
    .map((token) => {
      const m = CONTROL_KEY.exec(token);
      if (!m) return token;
      return String.fromCharCode(m[1]!.toLowerCase().charCodeAt(0) - 96);
    })
    .join("");
}

/**
 * Split keystrokes around each `C-c` that starts a line, by the same token
 * rule as `encodeKeystrokes`.
 *
 * The shell reads a pipe, not a terminal, so there is no line discipline to
 * turn a 0x03 byte into SIGINT. Written as a byte, `C-c` interrupted nothing:
 * the running command carried on, and the byte was read later as the first
 * character of the next command line (`zsh: command not found: ^Cecho`). The
 * caller sends a signal between the pieces instead, the way a terminal would.
 *
 * Only at the start of a line, with nothing but blanks before it since the
 * last newline: `echo "press C-c to quit"` is a sentence, and splitting it
 * around a signal would leave the shell waiting for a closing quote. Such a
 * token stays in its piece and is encoded as it always was.
 */
export function splitInterrupts(input: string): string[] {
  const pieces = [""];
  let lineStart = true;
  for (const token of input.split(/(\s+)/)) {
    if (token === "C-c" && lineStart) {
      pieces.push("");
      continue;
    }
    pieces[pieces.length - 1] += token;
    if (token.includes("\n")) lineStart = true;
    else if (token.trim() !== "") lineStart = false;
  }
  return pieces;
}

export interface TerminalSend {
  output: string;
  alive: boolean;
  cancelled?: true;
  exitCode?: number;
}

/**
 * A shell that stays alive between calls.
 *
 * Not a PTY: without a pseudo-terminal, full-screen programs will not render.
 * A REPL, a debugger and a long-running build all work, and `vim` does not.
 *
 * Output is read through a monotonic cursor rather than by clearing a buffer.
 * The old code emptied the buffer before each send, so anything that arrived
 * late — the tail of the previous command, a background job's line — was
 * either lost or attributed to the wrong call.
 */
/** The string the shell must print before it is considered started. */
export function readinessMarker(pid: number, generation: number): string {
  return `__motif_ready_${pid}_${generation}__`;
}

/**
 * The command that makes the shell print `marker`, written so that the command
 * itself does not contain it.
 *
 * An interactive bash with a prompt echoes what it is sent. If the command and
 * the output read the same, the reader matches the echo, consumes up to there,
 * and hands the real marker line back as the first `term` call's output.
 * Splitting the literal across two adjacent shell strings keeps the two
 * distinguishable — the shell concatenates them, the search does not.
 */
export function readinessProbe(marker: string): string {
  const split = marker.length >> 1;
  return [
    // With piped stdin, Bash can still enable job control (notably on macOS).
    // Keep its jobs in the detached shell's process group so one signal stops them.
    "set +m 2>/dev/null || true",
    // The prompt is not part of a command's output, and it names the user and
    // the host. Startup files set it again after the spawn environment's
    // empty PS1 (macOS /etc/zshrc does, as do most ~/.bashrc), and prompt
    // frameworks set it once more before every prompt, so it is cleared here,
    // after they have run, and again at each prompt from the end of the hook
    // list. zsh also marks a line without a final newline with `%` and a run
    // of spaces (PROMPT_SP). The user's hooks stay in place: direnv, for one,
    // lives in them.
    //
    // zsh's TRAPINT keeps a `C-c` sent while the shell is idle from doing
    // what an interrupted read does in zsh, which is to throw away the next
    // line it reads; that line would be the model's next command. While a
    // command runs it passes the interrupt on, so `sleep 30; echo next` stops
    // whole, as at a terminal. eval keeps zsh syntax away from a shell that
    // cannot parse it.
    `[ -n "$ZSH_VERSION" ] && eval 'unsetopt PROMPT_SP; __motif_idle=1; ` +
      `__motif_prompt() { PS1=; __motif_idle=1; }; __motif_preexec() { __motif_idle=; }; ` +
      `precmd_functions+=(__motif_prompt); preexec_functions+=(__motif_preexec); ` +
      `TRAPINT() { [[ -n $__motif_idle ]] && return 0; return $(( 128 + $1 )); }'`,
    // A newline, not `;`, so a PROMPT_COMMAND that ends in `;` or `&` still parses.
    `[ -n "$BASH_VERSION" ] && PROMPT_COMMAND=\${PROMPT_COMMAND:+"$PROMPT_COMMAND"$'\\n'}PS1=`,
    "PS1=",
    `echo "${marker.slice(0, split)}""${marker.slice(split)}"`,
    "",
  ].join("\n");
}

export class PersistentShell {
  private proc: ChildProcess | null = null;
  private buffer = "";
  private cursor = 0;
  private exitCode: number | undefined;
  private exited = false;
  private ready: Promise<void> | null = null;
  private spawns = 0;

  constructor(private readonly cwd: string) {}

  private ensure(): ChildProcess {
    if (this.proc !== null && !this.exited) return this.proc;
    const proc = spawn(process.env["SHELL"] ?? "/bin/bash", ["-i"], {
      cwd: this.cwd,
      env: { ...toolEnvironment(process.env), PS1: "", TERM: "dumb" },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    this.buffer = "";
    this.cursor = 0;
    this.exited = false;
    this.exitCode = undefined;
    const capture = (text: string) => {
      if (this.proc !== proc) return;
      this.buffer += text;
      // Trim from the front, and move the cursor with it, so a long-running
      // session cannot grow without bound and cannot lose its place either.
      if (this.buffer.length > 400_000) {
        const drop = this.buffer.length - 200_000;
        this.buffer = this.buffer.slice(drop);
        this.cursor = Math.max(0, this.cursor - drop);
      }
    };
    proc.stdout?.setEncoding("utf8").on("data", capture);
    proc.stderr?.setEncoding("utf8").on("data", capture);
    proc.stdin?.on("error", () => {
      if (this.proc === proc) this.close();
    });
    proc.on("exit", (code) => {
      if (this.proc !== proc) return;
      this.exited = true;
      this.exitCode = code ?? undefined;
    });
    proc.on("error", () => {
      if (this.proc === proc) this.exited = true;
    });
    this.proc = proc;
    this.ready = this.waitUntilStarted(proc, ++this.spawns);
    return proc;
  }

  /**
   * Block until the shell is actually running.
   *
   * `spawn` returns as soon as the process exists, not when bash has finished
   * reading its startup files. On a loaded machine that gap is longer than the
   * `duration_s` of a quick first command, so the call waits out its whole
   * budget against a shell that had not started, returns nothing, and the
   * model reads the empty string as "the command produced no output" — then
   * acts on it.
   *
   * A sentinel echo is the cheap way to know: the shell cannot print it before
   * it is ready to run commands. Its own line is consumed, so it never appears
   * in the first call's output.
   *
   * The marker is split across two adjacent shell strings so that the command
   * and its output do not contain the same text. An interactive bash with a
   * prompt echoes what it was sent — which is most machines, and was not the
   * one this was written on — and searching for an unsplit marker then finds
   * the echo, consumes up to there, and leaves the real output line sitting in
   * the buffer to be returned as the first call's result.
   */
  private async waitUntilStarted(proc: ChildProcess, generation: number): Promise<void> {
    const marker = readinessMarker(process.pid, generation);
    proc.stdin?.write(readinessProbe(marker));
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (this.proc !== proc || this.exited) return;
      const at = this.buffer.indexOf(marker, this.cursor);
      if (at !== -1) {
        const eol = this.buffer.indexOf("\n", at);
        this.cursor = eol === -1 ? this.buffer.length : eol + 1;
        return;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    // Fall through rather than throw: a shell that never echoes is still worth
    // sending to, and the caller finds out from an empty result either way.
  }

  get alive(): boolean {
    return this.proc !== null && !this.exited;
  }

  /**
   * Send keystrokes, wait, and return everything that arrived since.
   *
   * Text goes to the shell verbatim. A standalone `C-c` is delivered as SIGINT
   * rather than written, because no terminal sits on the pipe to do that.
   */
  async send(
    keystrokes: string,
    durationS: number,
    signal?: AbortSignal,
  ): Promise<TerminalSend> {
    if (signal?.aborted) return { output: "", alive: this.alive, cancelled: true };

    const proc = this.ensure();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopWaiting: () => void = () => {};
    const cancelled = new Promise<void>((resolve) => { stopWaiting = resolve; });
    const onAbort = () => {
      // stdin is a pipe. To stop the command and its children, terminate the
      // shell's process group. A later call creates a fresh session.
      if (this.proc === proc) this.close();
      stopWaiting();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await Promise.race([this.ready, cancelled]);
      if (!signal?.aborted && this.proc === proc && !this.exited) {
        const pieces = keystrokes === "" ? [] : splitInterrupts(keystrokes);
        for (const [i, piece] of pieces.entries()) {
          // A terminal delivers C-c to its foreground process group. With
          // job control off, that is the group the detached spawn made: the
          // shell and everything it started in the foreground. A background
          // job is in it too, but a shell without job control starts those
          // with SIGINT ignored, so they keep running as they would at a
          // terminal. The shell gets the signal as well, which is what lets
          // `sleep 30; echo next` stop as a whole instead of running on.
          if (i > 0 && proc.pid !== undefined) {
            try {
              process.kill(-proc.pid, "SIGINT");
            } catch {
              /* the group is gone; the exit handler reports it */
            }
            // Text sent in the same call is meant for whatever reads after
            // the interrupt. Written at once, it can reach bash while the
            // signal is still discarding the line being read, which then
            // eats the front of it.
            if (piece !== "") await new Promise((r) => setTimeout(r, 100));
            if (signal?.aborted || this.proc !== proc || this.exited) break;
          }
          if (piece !== "") proc.stdin?.write(encodeKeystrokes(piece));
        }
        const wait = Math.min(Math.max(durationS, 0), 60) * 1000;
        const elapsed = new Promise<void>((resolve) => { timer = setTimeout(resolve, wait); });
        await Promise.race([elapsed, cancelled]);
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }

    if (signal?.aborted) return { output: "", alive: false, cancelled: true };
    if (this.proc !== proc) return { output: "", alive: false };
    const output = this.buffer.slice(this.cursor);
    this.cursor = this.buffer.length;
    return {
      output,
      alive: this.alive,
      ...(this.exitCode !== undefined ? { exitCode: this.exitCode } : {}),
    };
  }

  close(): void {
    const pid = this.proc?.pid;
    this.proc = null;
    this.ready = null;
    this.exited = true;
    if (pid !== undefined) {
      // The group, not the leader: a shell that started a build leaves the
      // build running if only the shell is signalled.
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
    }
  }
}

/* ------------------------------------------------------------------ */

async function runBash(
  command: string,
  cwd: string,
  timeoutMs: number,
  policy: ExecutionPolicy,
  scratch: () => string,
  signal?: AbortSignal,
): Promise<ToolResult> {
  // Same process-group handling as hooks: a command that spawns children and
  // then times out would otherwise hang the loop on Linux, which is where this
  // actually runs.
  let argv: string[] | undefined;
  if (!policy.allowWrite) {
    const wrapped = detectSandbox().wrap(command, { cwd, scratch: scratch() });
    if (!wrapped) {
      return {
        ok: false,
        output:
          "this agent is read-only and no read-only sandbox is available on this host, " +
          "so running a program cannot be made safe. Install bubblewrap (Linux), or delegate " +
          "the work to an agent that is allowed to write.",
      };
    }
    argv = wrapped.slice(1);
    command = wrapped[0]!;
  }

  // Without `env` the command inherits this process's environment whole,
  // credentials and all; see `toolEnvironment`. A sandbox wrapper passes the
  // environment it is given on to the command it runs.
  const r = await runShell(command, {
    cwd,
    env: toolEnvironment(process.env),
    timeoutMs,
    ...(argv ? { argv } : {}),
    ...(signal ? { signal } : {}),
  });
  if (r.aborted) return { ok: false, output: `${r.output.trim()}\n(cancelled)`.trim() };
  if (r.timedOut) {
    return { ok: false, output: `${r.output.trim()}\n(killed after ${Math.round(r.ms / 1000)}s)`.trim() };
  }
  if (r.code === 0) return { ok: true, output: r.output.trim() || "(exit 0)" };
  // The status goes after the output whenever the command failed, not only
  // when it printed nothing. The model reads this text, not `ok`: a script
  // that printed "All checks passed" and then exited 3 was summarised as a
  // pass, and a segfault arrived as "(exit null)".
  if (r.code === null && r.signal === null) return { ok: false, output: r.output.trim() || "Failed to start the command." };
  const status = r.signal ? `(killed by ${r.signal})` : `(exit ${r.code})`;
  return { ok: false, output: `${r.output.trim()}\n${status}`.trim() };
}

function toLogicalLines(text: string): string[] {
  if (text === "") return [];
  const normalized = text.endsWith("\n") ? text.slice(0, -1) : text;
  return normalized.split("\n");
}

function readSlice(path: string, cwd: string, offset?: number, limit?: number): ToolResult {
  try {
    const text = readFileSync(resolve(cwd, path), "utf8");
    const lines = toLogicalLines(text);
    const start = Math.max(0, (offset ?? 1) - 1);
    const end = limit !== undefined ? start + limit : lines.length;
    const slice = lines.slice(start, end);
    const numbered = slice.map((l, i) => `${start + i + 1}\t${l}`).join("\n");
    const remaining = Math.max(0, lines.length - end);
    const more = remaining > 0 ? (numbered ? `\n… ${remaining} more lines` : `… ${remaining} more lines`) : "";
    return { ok: true, output: numbered + more };
  } catch (err) {
    return { ok: false, output: String(err) };
  }
}


/**
 * Write a file whole, without a shell anywhere in the path.
 *
 * This exists because of what the model did when it did not exist. Given only
 * `apply_patch` and `bash`, it wrote files through heredocs — and said so:
 * "Let me rewrite the file directly using bash to avoid patch issues", "I'll
 * use a Python script to write the file to avoid shell escaping issues". Over
 * one campaign, 85% of its edit attempts went through the shell, and the same
 * file was rewritten up to ten times in a single task; roughly a third of every
 * token it generated was a file it had already written once.
 *
 * A heredoc puts the file's contents through the shell, so every backtick, `$`
 * and quote in the content becomes an escaping problem the model has to solve
 * on top of the actual task. Here the content is an argument. Nothing in it is
 * interpreted.
 *
 * Parent directories are created because the alternative is a `mkdir -p` turn,
 * and a turn costs a model request.
 */
function writeFile(path: string, content: string, cwd: string): ToolResult {
  try {
    const target = resolve(cwd, path);
    mkdirSync(dirname(target), { recursive: true });
    const existed = existsSync(target);
    writeFileSync(target, content, "utf8");
    const lines = toLogicalLines(content).length;
    return {
      ok: true,
      output: `${existed ? "replaced" : "created"} ${path} (${lines} lines, ${Buffer.byteLength(content, "utf8")} bytes)`,
    };
  } catch (err) {
    return { ok: false, output: String(err) };
  }
}

/** Files a unified diff touches, for the hook payload. */
export function patchPaths(patch: string): string[] {
  const paths = new Set<string>();
  for (const line of patch.split("\n")) {
    const m = /^\+\+\+ [ab]\/(.+)$/.exec(line) ?? /^\+\+\+ (.+)$/.exec(line);
    if (m?.[1] && m[1] !== "/dev/null") paths.add(m[1].trim());
  }
  return [...paths];
}

/**
 * One line naming the likely cause of a rejected patch.
 *
 * `git apply` reports what it found, not what to do about it, and its wording
 * assumes a human who knows the diff format. Across a campaign of failures the
 * causes fell into three buckets and none of them are guessable from git's own
 * message: a diff with no `+++` header at all, a header naming a path that is
 * not in the tree, and hunks whose context does not match the file — which for
 * a model usually means it diffed against what it believes the file contains
 * rather than reading it first.
 *
 * The hint is appended, never substituted: git's message is the evidence and
 * hiding it would make a wrong hint unfalsifiable.
 */
export function patchHint(patch: string, gitOutput: string): string {
  const hasHeader = /^\+\+\+ /m.test(patch) && /^--- /m.test(patch);
  if (!hasHeader) {
    return "\nhint: no `--- a/path` and `+++ b/path` header pair was found."
      + " A bare `@@` hunk cannot be applied — say which file it belongs to.";
  }
  if (/does not exist in index|No such file or directory|new file/i.test(gitOutput)) {
    return "\nhint: the path in the header is not in the tree."
      + " Check it, and for a file being created use `--- /dev/null`.";
  }
  if (/patch failed|while searching for|does not apply/i.test(gitOutput)) {
    return "\nhint: the context lines do not match the file."
      + " Read the file and diff against what it actually contains.";
  }
  return "";
}

/* ------------------------------------------------------------------ */

export class ToolExecutor implements Executor {
  private readonly shell: PersistentShell;
  private readonly timeoutMs: number;
  private readonly policy: ExecutionPolicy;
  private scratch: string | undefined;

  /** The one writable directory a sandboxed command gets, created on demand. */
  private scratchDir(): string {
    this.scratch ??= makeScratch();
    return this.scratch;
  }

  constructor(private readonly opts: ExecutorOptions) {
    this.shell = new PersistentShell(opts.cwd);
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.policy =
      opts.policy ??
      fullPolicy(opts.cwd, ["done", "bash", "read", "write", "apply_patch", "term", "skill", "task", "mcp"]);
  }

  async run(call: ToolInvocation, signal?: AbortSignal): Promise<ToolResult> {
    const { cwd, hooks } = this.opts;
    if (signal?.aborted) return { ok: false, output: "Tool call cancelled before execution." };

    // Policy first. A call the agent is not allowed to make should not reach a
    // hook, which might have side effects of its own.
    const decision = approve(this.policy, call);
    const skillResourceRead = call.name === "read" && this.policy.allowedTools.has("read") &&
      this.opts.skills?.canReadResource(str(call.arguments, "path"), cwd) === true;
    if (!decision.allowed && !skillResourceRead) {
      return { ok: false, output: `refused by execution policy: ${decision.reason}` };
    }

    const localMcpControl = call.name === "mcp" && call.arguments.server === "__motif_host__";
    if (this.opts.confirm && CONFIRMED_TOOLS.has(call.name) && !localMcpControl) {
      const verdict = await this.opts.confirm(call);
      if (verdict === "deny") {
        // Worded for the model: what happened, and what to do about it. Not
        // a failure — nothing broke — so it does not start a repair turn
        // telling the model to read the error and fix it.
        return {
          ok: true,
          output: "The person declined this tool call. Do not retry it as it was; ask what they would prefer, or take a different approach.",
        };
      }
    }

    if (signal?.aborted) return { ok: false, output: "Tool call cancelled before execution." };
    if (hooks) {
      const pre = await runHooks(hooks, {
        event: "PreToolUse",
        tool: call.name,
        cwd,
        payload: { arguments: call.arguments },
        ...(signal ? { signal } : {}),
      });
      for (const h of pre) this.opts.onHook?.("PreToolUse", h.label, h.ok);
      if (wasBlocked(pre)) {
        return { ok: false, output: `blocked by a PreToolUse hook: ${pre[pre.length - 1]?.output ?? ""}` };
      }
    }

    if (signal?.aborted) return { ok: false, output: "Tool call cancelled before execution." };
    const result = await this.dispatch(call, signal);

    if (hooks && !signal?.aborted) {
      const paths =
        call.name === "apply_patch"
          ? patchPaths(str(call.arguments, "patch"))
          : call.name === "write"
            ? [str(call.arguments, "path")]
            : [];
      const post = await runHooks(hooks, {
        event: "PostToolUse",
        tool: call.name,
        paths,
        cwd,
        payload: { ok: result.ok },
        ...(signal ? { signal } : {}),
      });
      for (const h of post) this.opts.onHook?.("PostToolUse", h.label, h.ok);
      // Hook output is appended, not merged: a failing formatter is information
      // the model should see without it looking like the tool itself failed.
      const failed = post.filter((h) => !h.ok);
      if (failed.length > 0) {
        // Bounded outputs are protocol envelopes, not free-form terminal text.
        // Keep their JSON, result handles and execution state byte-for-byte;
        // onHook above reports the independent post-processing failure.
        if (result.bounded) return result;
        return {
          ok: result.ok,
          output: `${result.output}\n\n[hooks] ${failed.map((h) => `${h.label}: ${h.output}`).join("; ")}`,
        };
      }
    }
    return result;
  }

  private async dispatch(call: ToolInvocation, signal?: AbortSignal): Promise<ToolResult> {
    const cwd = this.opts.cwd;
    const args = call.arguments;
    switch (call.name) {
      case "bash":
        return runBash(
          str(args, "command"),
          cwd,
          (num(args, "timeout_s") ?? this.timeoutMs / 1000) * 1000,
          this.policy,
          () => this.scratchDir(),
          signal,
        );

      case "term": {
        const r = await this.shell.send(str(args, "keystrokes"), num(args, "duration_s") ?? 1, signal);
        if (r.cancelled) {
          return {
            ok: false,
            output: "Terminal call cancelled. The next `term` call will start a fresh shell.",
          };
        }
        if (!r.alive) {
          // Saying so beats returning empty output that reads as "nothing
          // happened yet" for the rest of the session.
          return {
            ok: false,
            output: `${r.output}\n(the terminal session has exited${r.exitCode !== undefined ? ` with code ${r.exitCode}` : ""}; the next \`term\` call will start a fresh shell)`.trim(),
          };
        }
        return { ok: true, output: r.output || "(no output yet — send empty keystrokes to wait longer)" };
      }

      case "read":
        return readSlice(str(args, "path"), cwd, num(args, "offset"), num(args, "limit"));

      case "write":
        return writeFile(str(args, "path"), str(args, "content"), cwd);

      case "apply_patch": {
        // argv and stdin, never a shell. The patch is data: a heredoc
        // delimiter, a backtick or a `$(...)` inside it is text here, and a
        // program if it goes through a shell.
        //
        // Three departures from a bare `git apply`, each one measured against
        // a campaign in which this tool failed 11 times out of 12 and the
        // model gave up on it and rewrote whole files through `bash` instead.
        //
        // A trailing newline is added when the model left it off. `git apply`
        // requires the patch to end in one and reports its absence as "corrupt
        // patch at line N", pointing at the last line rather than at the
        // missing byte after it. Five of those eleven patches ended without a
        // newline.
        //
        // `--recount` derives hunk line counts from the hunk body instead of
        // trusting the `@@` header. Getting `@@ -1,5 +1,7 @@` right means
        // counting two interleaved sequences by hand, and the counts were
        // wrong far more often than the diff itself was. Neither of these two
        // is sufficient alone: on the one patch where both applied, the
        // newline alone still failed and `--recount` alone still failed.
        //
        // `LC_ALL=C` because git speaks the host's language otherwise. On the
        // box this was measured on, the model was being handed
        // "error: 패치가 14번 줄에서 망가졌습니다" and asked to repair from it.
        // It also means the tool behaves the same on every machine, which a
        // harness that reports numbers has to.
        const patch = str(args, "patch");
        const r = await runShell("git", {
          argv: ["apply", "--whitespace=nowarn", "--recount", "-"],
          cwd,
          stdin: patch.endsWith("\n") ? patch : `${patch}\n`,
          env: { ...toolEnvironment(process.env), LC_ALL: "C", LANG: "C" },
          timeoutMs: this.timeoutMs,
          ...(signal ? { signal } : {}),
        });
        if (r.aborted) return { ok: false, output: "(cancelled)" };
        if (r.code === 0) return { ok: true, output: r.output.trim() || "applied" };
        const git = r.output.trim();
        return { ok: false, output: `${git || `(exit ${r.code})`}${patchHint(patch, git)}` };
      }

      case "skill": {
        const reg = this.opts.skills;
        if (!reg) return { ok: false, output: "no skills are loaded" };
        const result = reg.load(str(args, "name"), { invocation: "model", cwd, ...(typeof args.arguments === "string" ? { arguments: args.arguments } : {}) });
        // The registry validates its complete byte budget. Do not let the loop
        // silently remove the middle of an instruction sheet at the tool cap.
        return { ...result, ...(result.ok ? { bounded: true } : {}) };
      }

      case "task": {
        const run = this.opts.runAgent;
        if (!run) return { ok: false, output: "subagents are not available in this session" };
        const prompt = str(args, "prompt");
        if (prompt.trim() === "") {
          // Rejected before anything is spawned: a child with no task burns a
          // model run to produce a summary of nothing.
          return { ok: false, output: "task needs a non-empty `prompt`; nothing was delegated" };
        }
        try {
          const out = await run(str(args, "agent"), prompt, call.id);
          const head = `[${out.runId}] `;
          if (!out.ok) {
            return {
              ok: false,
              output: `${head}subagent did not finish (${out.reason})${out.summary ? `: ${out.summary}` : ""}`,
            };
          }
          return { ok: true, output: `${head}${out.summary ?? "(no summary)"}` };
        } catch (err) {
          return { ok: false, output: String(err) };
        }
      }

      case "mcp": {
        const callMcp = this.opts.callMcp;
        if (!callMcp) return { ok: false, output: "no MCP servers are connected" };
        let parsed: unknown = args.args ?? {};
        // Old programmatic callers can still send strings. New sessions only
        // advertise an object, so their prefix does not change during a run.
        if (typeof parsed === "string") {
          try {
            parsed = JSON.parse(parsed);
          } catch {
            return { ok: false, output: "args must be an object (or a valid legacy JSON object string)" };
          }
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          return { ok: false, output: "args must be an object" };
        }
        const server = str(args, "server");
        const method = str(args, "method");
        let observed = false;
        // A trusted profile may request one fixed observation. Re-enter the
        // ordinary executor so no approval, policy or hook boundary is bypassed.
        const observe = method === "browser_snapshot" ? undefined : async (): Promise<ToolResult> => {
          if (observed) return { ok: false, output: "MCP snapshot observation was already attempted; no tool was dispatched." };
          observed = true;
          if (signal?.aborted) return { ok: false, output: "MCP snapshot observation cancelled before execution." };
          return this.run({
            id: `${call.id}-snapshot`, name: "mcp",
            arguments: { server, method: "browser_snapshot", args: {} },
            validated: true, repaired: false,
          }, signal);
        };
        try {
          const outcome = await callMcp(server, method, parsed, signal, observe);
          return typeof outcome === "string" ? { ok: true, output: outcome } : outcome;
        } catch (err) {
          return { ok: false, output: String(err) };
        }
      }

      case "done":
        // Handled by the loop, which owns the two-step confirmation.
        return { ok: true, output: "" };

      default:
        return { ok: false, output: `unknown tool: ${call.name}` };
    }
  }

  close(): void {
    this.shell.close();
  }
}
