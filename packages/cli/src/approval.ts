import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

/** Where a `--permissions ask` decision is read from and reported to. */
export interface ApprovalChannel {
  input: Readable;
  output: Writable;
  /** A person can answer only when both input and output are terminals. */
  interactive: boolean;
}

/**
 * Decides one gated tool call for a one-shot or print run. With a terminal the
 * person is asked on the output stream (stderr, so stdout stays the final
 * answer). Without one, or when input ends before an answer, the call is
 * refused: missing input never means consent.
 */
export function askForApproval(call: { name: string }, channel: ApprovalChannel): Promise<"allow" | "deny"> {
  if (!channel.interactive) {
    channel.output.write(`refused ${call.name}: --permissions ask has no approval channel in this run; use --permissions auto to allow it\n`);
    return Promise.resolve("deny");
  }
  return new Promise((resolve) => {
    const rl = createInterface({ input: channel.input, output: channel.output, terminal: false });
    let settled = false;
    const finish = (verdict: "allow" | "deny"): void => {
      if (settled) return;
      settled = true;
      rl.close();
      resolve(verdict);
    };
    rl.once("close", () => finish("deny"));
    rl.question(`Allow ${call.name}? [y/N] `, (answer) => {
      finish(/^(?:y|yes)$/i.test(answer.trim()) ? "allow" : "deny");
    });
  });
}
