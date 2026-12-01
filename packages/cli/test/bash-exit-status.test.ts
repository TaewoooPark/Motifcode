/**
 * What the model is told about how a command ended.
 *
 * The model reads the output text, not `ok`. A failing command that printed
 * something used to arrive as just its output, so "All checks passed" followed
 * by `exit 3` was read as a pass, and a command killed by a signal arrived as
 * "(exit null)".
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ToolExecutor } from "../src/executor.js";

const call = (args: Record<string, unknown>) => ({ id: "1", name: "bash", arguments: args, repaired: false, validated: true as const });

describe("bash exit status", () => {
  it("names a failing exit code or signal even when the command printed something", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "motif-bash-status-"));
    const ex = new ToolExecutor({ cwd });
    expect(await ex.run(call({ command: "echo 'All checks passed'; exit 3" }))).toEqual({
      ok: false,
      output: "All checks passed\n(exit 3)",
    });
    expect(await ex.run(call({ command: "kill -SEGV $$" }))).toEqual({ ok: false, output: "(killed by SIGSEGV)" });
    expect(await ex.run(call({ command: "echo fine" }))).toEqual({ ok: true, output: "fine" });
    ex.close();
  });

  it("keeps the spawn diagnostic when the working directory disappears", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "motif-bash-spawn-"));
    const ex = new ToolExecutor({ cwd });
    rmSync(cwd, { recursive: true });
    try {
      const result = await ex.run(call({ command: "echo ok" }));
      expect(result.ok).toBe(false);
      expect(result.output).toContain("ENOENT");
      expect(result.output).not.toContain("(exit null)");
    } finally {
      ex.close();
    }
  });
});
