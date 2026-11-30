import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { ToolInvocation } from "@motifcode/core";
import { sanitize } from "@motifcode/tui";

type ApprovalCall = Pick<ToolInvocation, "name" | "arguments">;

/** Where a `--permissions ask` decision is read from and reported to. */
export interface ApprovalChannel {
  input: Readable;
  output: Writable;
  /** A person can answer only when both input and output are terminals. */
  interactive: boolean;
  signal?: AbortSignal;
}

/** Keep model-provided arguments single-line, bounded and inert on a terminal. */
function preview(value: unknown): string {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  const limit = 240;
  return JSON.stringify(sanitize(text.slice(0, limit))) + (text.length > limit ? "…" : "");
}

function describe(call: ApprovalCall): string {
  const args = call.arguments;
  switch (call.name) {
    case "bash": return `Command ${preview(args.command)}`;
    case "write": return `File ${preview(args.path)}, content ${preview(args.content)}`;
    case "apply_patch": return `Patch ${preview(args.patch)}`;
    case "term": return `Terminal input ${preview(args.keystrokes)}`;
    case "mcp": return `MCP ${preview(args.server)} / ${preview(args.method)}, arguments ${preview(args.args)}`;
    default: return preview(args);
  }
}

/** Ask on stderr. Missing input or cancellation never means consent. */
export function askForApproval(call: ApprovalCall, channel: ApprovalChannel): Promise<"allow" | "deny"> {
  const { input, output, signal } = channel;
  if (signal?.aborted) return Promise.resolve("deny");
  if (!channel.interactive || !input.readable) {
    output.write(`refused ${call.name}: --permissions ask has no approval channel in this run; use --permissions auto to allow it\n`);
    return Promise.resolve("deny");
  }
  return new Promise((resolve) => {
    const rl = createInterface({ input, output, terminal: false });
    let settled = false;
    const finish = (verdict: "allow" | "deny", answered = false): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      rl.close();
      if (!answered) output.write("\n");
      resolve(verdict);
    };
    const onAbort = (): void => finish("deny");
    signal?.addEventListener("abort", onAbort, { once: true });
    rl.once("close", onAbort);
    rl.once("error", onAbort);
    output.write(`${describe(call)}\n`);
    rl.question(`Allow ${call.name}? [y/N] `, (answer) => {
      // Readline emits an unterminated last line at EOF. Only a submitted
      // answer can grant permission.
      if (input.readableEnded) { finish("deny"); return; }
      finish(/^(?:y|yes)$/i.test(answer.trim()) ? "allow" : "deny", true);
    });
  });
}
