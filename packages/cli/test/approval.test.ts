import { describe, expect, it } from "vitest";
import { PassThrough } from "node:stream";
import { askForApproval } from "../src/approval.js";

function channel(interactive: boolean) {
  const input = new PassThrough();
  let written = "";
  const output = new PassThrough();
  output.on("data", (chunk: Buffer) => { written += chunk.toString("utf8"); });
  return { input, output, interactive, text: () => written };
}

describe("askForApproval", () => {
  it("allows a call when the person answers yes", async () => {
    const ch = channel(true);
    const pending = askForApproval({ name: "write" }, ch);
    ch.input.end("y\n");
    await expect(pending).resolves.toBe("allow");
    expect(ch.text()).toContain("Allow write? [y/N]");
  });

  it("denies a call when the person answers no or anything else", async () => {
    const ch = channel(true);
    const pending = askForApproval({ name: "bash" }, ch);
    ch.input.write("no thanks\n");
    await expect(pending).resolves.toBe("deny");
  });

  it("denies a call when input ends before any answer", async () => {
    const ch = channel(true);
    const pending = askForApproval({ name: "apply_patch" }, ch);
    ch.input.end();
    await expect(pending).resolves.toBe("deny");
  });

  it("refuses without prompting when there is no terminal", async () => {
    const ch = channel(false);
    await expect(askForApproval({ name: "write" }, ch)).resolves.toBe("deny");
    expect(ch.text()).toContain("refused write: --permissions ask has no approval channel");
    expect(ch.text()).not.toContain("[y/N]");
  });
});
