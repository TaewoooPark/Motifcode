/**
 * Killing a shell command and everything it started.
 *
 * `spawn(cmd, { shell: true })` gives you a shell, not the program you asked
 * for. Killing that shell leaves its children running, and on Linux those
 * children hold the inherited stdio pipes open, so `close` never fires and the
 * caller waits forever. On macOS the same code happens to work, which is how
 * this survived local testing and only failed in CI — on the platform the
 * harness actually deploys to.
 *
 * The fix is to put the command in its own process group and signal the group.
 * Both the timeout path and the ordinary bash tool need it, so it lives here.
 */

import { spawn, type SpawnOptions } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export interface RunResult {
  code: number | null;
  /**
   * The signal that ended the process, when one did. `code` is null then, and
   * a caller that only prints the code shows "(exit null)", which says nothing
   * about a segfault or an OOM kill.
   */
  signal: NodeJS.Signals | null;
  output: string;
  timedOut: boolean;
  /** The caller's signal fired; the process group was killed. */
  aborted: boolean;
  ms: number;
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Characters of combined stdout+stderr to keep. */
  outputCap?: number;
  /** Written to the child's stdin and closed. */
  stdin?: string;
  /**
   * Cancels the command and everything it started.
   *
   * Without this, Ctrl-C left a compile running and the loop waiting on a
   * process nobody could see any more.
   */
  signal?: AbortSignal;
  /**
   * Run `command` directly with these arguments instead of through a shell.
   *
   * Used wherever the payload is data rather than a program — `git apply`
   * reading a patch on stdin, for instance. A patch containing a heredoc
   * delimiter, backticks or `$()` is just text here, where in a shell it is a
   * program.
   */
  argv?: string[];
}

/** SIGKILL the whole group; the leader alone is not enough. */
function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone, or the platform refused a group signal — fall back to the
    // leader so we at least do not leave the obvious process behind.
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* nothing left to kill */
    }
  }
}

export function runShell(command: string, opts: RunOptions): Promise<RunResult> {
  const started = Date.now();
  const cap = opts.outputCap ?? 200_000;

  return new Promise((resolve) => {
    const spawnOpts: SpawnOptions = {
      shell: opts.argv === undefined,
      // Its own process group, so one signal reaches every descendant.
      detached: true,
      stdio: [opts.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    };
    if (opts.cwd !== undefined) spawnOpts.cwd = opts.cwd;
    if (opts.env !== undefined) spawnOpts.env = opts.env;

    const child = opts.argv === undefined ? spawn(command, spawnOpts) : spawn(command, opts.argv, spawnOpts);

    if (opts.stdin !== undefined) {
      child.stdin?.on("error", () => {
        // A command that exits without reading stdin gives EPIPE. That is the
        // command's business, not a failure of this function.
      });
      child.stdin?.end(opts.stdin);
    }

    // One decoder per stream. A pipe delivers bytes in chunks of whatever size
    // the kernel chose, and a chunk boundary falls inside a multi-byte
    // character as often as not; decoding each chunk on its own turned every
    // such character into U+FFFD — in Korean output, about one per 64 KB.
    // The decoder holds an incomplete sequence back until the rest arrives.
    let out = "";
    const collector = () => {
      const decoder = new StringDecoder("utf8");
      const append = (text: string) => {
        const room = cap - out.length;
        if (room > 0 && text !== "") out += text.slice(0, room);
      };
      return {
        data: (chunk: Buffer) => append(decoder.write(chunk)),
        end: () => append(decoder.end()),
      };
    };
    const stdout = collector();
    const stderr = collector();
    child.stdout?.on("data", stdout.data);
    child.stderr?.on("data", stderr.data);

    let timedOut = false;
    let aborted = false;
    let settled = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      stdout.end();
      stderr.end();
      resolve({ code, signal, output: out, timedOut, aborted, ms: Date.now() - started });
    };

    const onAbort = () => {
      aborted = true;
      killGroup(child.pid);
      setTimeout(() => finish(null), 200);
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    // Set the moment the process ends. The 50 ms grace after `exit` below is
    // only for collecting the last of the output; a timeout that fires inside
    // it would otherwise mark a command that finished with 0 as timed out and
    // signal a group that has already gone.
    let exited = false;
    const timer = setTimeout(() => {
      if (exited) return;
      timedOut = true;
      killGroup(child.pid);
      // Resolve on a short grace period rather than waiting for `close`: a
      // grandchild may still hold the pipes, which is the whole failure this
      // module exists to avoid.
      setTimeout(() => finish(null), 200);
    }, opts.timeoutMs);

    // `exit` fires when the process ends; `close` waits for stdio, which can
    // outlive it. Prefer `close` when it comes, but never depend on it.
    child.on("close", (code, signal) => finish(code, signal));
    child.on("exit", (code, signal) => {
      exited = true;
      setTimeout(() => finish(code, signal), 50);
    });
    child.on("error", (err) => {
      out += String(err);
      finish(null);
    });
  });
}
