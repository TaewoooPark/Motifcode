import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { askForApproval } from "../src/approval.js";

const write = { name: "write", arguments: { path: "marker.txt", content: "FIXTURE" } };

function channel(interactive: boolean, signal?: AbortSignal) {
  const input = new PassThrough();
  let written = "";
  const output = new PassThrough();
  output.on("data", (chunk: Buffer) => { written += chunk.toString("utf8"); });
  return { input, output, interactive, ...(signal ? { signal } : {}), text: () => written };
}

describe("askForApproval", () => {
  it("shows the requested target and allows a submitted yes", async () => {
    const ch = channel(true);
    const pending = askForApproval(write, ch);
    ch.input.end("y\n");
    await expect(pending).resolves.toBe("allow");
    expect(ch.text()).toContain('File "marker.txt", content "FIXTURE"');
    expect(ch.text()).toContain("Allow write? [y/N]");
  });

  it("denies a call when the person answers no or anything else", async () => {
    const ch = channel(true);
    const pending = askForApproval({ name: "bash", arguments: { command: "echo hi" } }, ch);
    ch.input.write("no thanks\n");
    await expect(pending).resolves.toBe("deny");
  });

  it.each(["", "y", "yes"])("denies EOF without a submitted answer (%s)", async (partial) => {
    const ch = channel(true);
    const pending = askForApproval(write, ch);
    ch.input.end(partial);
    await expect(pending).resolves.toBe("deny");
  });

  it("refuses without prompting when there is no terminal", async () => {
    const ch = channel(false);
    await expect(askForApproval(write, ch)).resolves.toBe("deny");
    expect(ch.text()).toContain("refused write: --permissions ask has no approval channel");
    expect(ch.text()).not.toContain("[y/N]");
  });

  it("cancels a pending question without consuming later input", async () => {
    const controller = new AbortController();
    const ch = channel(true, controller.signal);
    const pending = askForApproval(write, ch);
    controller.abort();
    await expect(pending).resolves.toBe("deny");
    expect(ch.input.listenerCount("data")).toBe(0);
  });

  it("asks again for each consecutive call", async () => {
    const ch = channel(true);
    const first = askForApproval(write, ch);
    ch.input.write("yes\n");
    await expect(first).resolves.toBe("allow");

    const second = askForApproval({ name: "write", arguments: { ...write.arguments, path: "second.txt" } }, ch);
    ch.input.write("n\n");
    await expect(second).resolves.toBe("deny");
    expect(ch.text()).toContain('File "second.txt"');
  });

  it("quotes control sequences in a bounded command preview", async () => {
    const ch = channel(true);
    const command = "echo safe\u001b[2J\r\n" + "X".repeat(1_000);
    const pending = askForApproval({ name: "bash", arguments: { command } }, ch);
    ch.input.end("n\n");
    await expect(pending).resolves.toBe("deny");
    expect(ch.text()).toContain("echo safe^[[2J^M\\n");
    expect(ch.text()).not.toContain("\u001b");
    expect(ch.text()).toContain("…");
    expect(ch.text().length).toBeLessThan(300);
  });
});
