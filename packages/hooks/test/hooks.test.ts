import { describe, expect, it, vi } from "vitest";
import { runHook, runHooks, runShell, selectHooks, wasBlocked, type HookConfig } from "../src/index.js";

describe("matching", () => {
  const config: HookConfig = {
    PostToolUse: [
      { matcher: "apply_patch", command: "echo patched" },
      { matcher: "bash|term", command: "echo shell" },
      { command: "echo always" },
    ],
  };

  it("matches an exact tool name", () => {
    const hits = selectHooks(config, { event: "PostToolUse", tool: "apply_patch" });
    expect(hits.map((h) => h.command)).toEqual(["echo patched", "echo always"]);
  });

  it("matches a simple alternation", () => {
    expect(selectHooks(config, { event: "PostToolUse", tool: "term" }).map((h) => h.command)).toEqual([
      "echo shell",
      "echo always",
    ]);
  });

  it("does not match by prefix", () => {
    // No globbing on purpose: a matcher that silently catches more than
    // intended is worse than one that is verbose.
    expect(selectHooks(config, { event: "PostToolUse", tool: "apply" })).toHaveLength(1);
  });

  it("ignores unrelated events", () => {
    expect(selectHooks(config, { event: "SessionStart" })).toHaveLength(0);
  });
});

describe("execution", () => {
  it("captures output and exit status", async () => {
    const out = await runHook({ command: "echo hello" }, { event: "PostToolUse" });
    expect(out.ok).toBe(true);
    expect(out.output).toBe("hello");
    expect(out.label).toBe("echo");
  });

  it("reports a non-zero exit without throwing", async () => {
    // A broken formatter must not end a session.
    const out = await runHook({ command: "exit 3" }, { event: "PostToolUse" });
    expect(out.ok).toBe(false);
    expect(out.blocked).toBe(false);
  });

  it("names the event and tool in the environment", async () => {
    const out = await runHook(
      { command: 'echo "$MOTIF_EVENT $MOTIF_TOOL"' },
      { event: "PostToolUse", tool: "apply_patch" },
    );
    expect(out.output).toBe("PostToolUse apply_patch");
  });

  it("delivers paths on stdin as JSON rather than as a joined string", async () => {
    // `MOTIF_PATHS="a.ts b.ts"` cannot represent a filename containing a
    // space, and an environment variable is visible to every process the hook
    // starts.
    const out = await runHook(
      { command: "cat" },
      { event: "PostToolUse", tool: "apply_patch", paths: ["a.ts", "a file with spaces.ts"] },
    );
    const payload = JSON.parse(out.output) as { paths: string[]; event: string };
    expect(payload.event).toBe("PostToolUse");
    expect(payload.paths).toEqual(["a.ts", "a file with spaces.ts"]);
  });

  it("kills a hook that overruns its timeout", async () => {
    const out = await runHook({ command: "sleep 5", timeoutMs: 120 }, { event: "PostToolUse" });
    expect(out.ok).toBe(false);
    expect(out.ms).toBeLessThan(3000);
  });

  it("caps runaway output so it cannot eat the context", async () => {
    const out = await runHook(
      { command: "yes abcdefghij | head -20000", timeoutMs: 10_000 },
      { event: "PostToolUse" },
    );
    expect(out.output.length).toBeLessThan(9000);
  });
});

describe("blocking", () => {
  it("vetoes a tool call when a blocking PreToolUse hook fails", async () => {
    const config: HookConfig = {
      PreToolUse: [{ matcher: "bash", command: "exit 1", blocking: true }],
    };
    const outcomes = await runHooks(config, { event: "PreToolUse", tool: "bash" });
    expect(wasBlocked(outcomes)).toBe(true);
  });

  it("stops at the first veto", async () => {
    const config: HookConfig = {
      PreToolUse: [
        { command: "exit 1", blocking: true },
        { command: "echo never" },
      ],
    };
    const outcomes = await runHooks(config, { event: "PreToolUse", tool: "bash" });
    expect(outcomes).toHaveLength(1);
  });

  it("treats a failing post hook as advisory", async () => {
    const config: HookConfig = { PostToolUse: [{ command: "exit 1", blocking: true }] };
    const outcomes = await runHooks(config, { event: "PostToolUse", tool: "bash" });
    // `blocking` only means anything before the call; afterwards there is
    // nothing left to block.
    expect(wasBlocked(outcomes)).toBe(false);
  });
});

describe("process groups", () => {
  it("kills grandchildren, not just the shell", async () => {
    // `shell: true` gives you a shell, not your command. Killing the shell
    // leaves `sleep` running, and on Linux it holds the inherited pipes open so
    // `close` never fires and the caller hangs forever. macOS happened to work,
    // which is why this only failed in CI — on the platform we deploy to.
    const started = Date.now();
    const out = await runHook(
      { command: "sleep 30 & sleep 30 & wait", timeoutMs: 150 },
      { event: "PostToolUse" },
    );
    expect(out.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(3000);
  }, 8000);

  it("reports a timeout as a failure with its partial output", async () => {
    const r = await runShell("echo before; sleep 30", { timeoutMs: 200 });
    expect(r.timedOut).toBe(true);
    expect(r.output).toContain("before");
  }, 8000);

  it("does not call a command that already exited a timeout", async () => {
    // The 50 ms after `exit` is for collecting output. A timeout that came due
    // inside it used to mark a command that finished with 0 as timed out. Only
    // setTimeout is faked, so the order is fixed: the limit (10 ms) falls
    // before the grace (50 ms), and the real exit is seen as the grace timer
    // appearing. The background sleep holds the pipes so `close` cannot
    // settle the result first.
    const realSetTimeout = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = runShell("sleep 2 & echo work-done", { timeoutMs: 10 });
      while (vi.getTimerCount() < 2) await new Promise((r) => realSetTimeout(r, 5));
      vi.advanceTimersByTime(60);
      const r = await pending;
      expect({ code: r.code, timedOut: r.timedOut }).toEqual({ code: 0, timedOut: false });
    } finally {
      vi.useRealTimers();
    }
  }, 8000);

  it("keeps multi-byte characters whole across pipe chunks", async () => {
    // 180 KB of Hangul arrives in several pipe reads, and a read boundary
    // falls inside a three-byte syllable unless the prefix happens to align.
    for (const lead of ["a", "ab"]) {
      const r = await runShell(process.execPath, {
        argv: ["-e", `process.stdout.write(${JSON.stringify(lead)} + "가".repeat(60000))`],
        timeoutMs: 10_000,
      });
      expect(r.output).not.toContain("\uFFFD");
      expect(r.output).toBe(lead + "가".repeat(60000));
    }
  }, 20_000);
});
