import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolInvocation } from "@motifcode/core";
import { PersistentShell, ToolExecutor } from "../src/executor.js";

async function waitForMarker(path: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!existsSync(path) && Date.now() < deadline) await wait(10);
  expect(existsSync(path), `expected the real process to write ${path}`).toBe(true);
}

function term(keystrokes: string, duration_s: number): ToolInvocation {
  return { id: "term-test", name: "term", arguments: { keystrokes, duration_s }, repaired: false, validated: true };
}

describe.skipIf(process.platform === "win32")("PersistentShell cancellation", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "motif-shell-abort-"));
    vi.stubEnv("HOME", dir);
    vi.stubEnv("SHELL", "/bin/bash");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("stops the shell and its running descendant, then starts a fresh shell", { timeout: 15_000 }, async () => {
    const executor = new ToolExecutor({ cwd: dir });
    const controller = new AbortController();
    try {
      const original = executor.run(term(
        "export MOTIF_TERM_CANCEL_STATE=old; " +
          "/bin/sh -c 'printf started > started.txt; sleep 1; printf child > child.txt'; " +
          "printf parent > parent.txt\n",
        10,
      ), controller.signal);
      await waitForMarker(join(dir, "started.txt"));
      controller.abort();

      expect(await original).toEqual({
        ok: false,
        output: "Terminal call cancelled. The next `term` call will start a fresh shell.",
      });
      const recovery = await executor.run(term(
        'printf "%s" "${MOTIF_TERM_CANCEL_STATE:-fresh}" > recovered.txt\n',
        0.3,
      ));
      await waitForMarker(join(dir, "recovered.txt"));
      expect(recovery.ok).toBe(true);
      expect(readFileSync(join(dir, "recovered.txt"), "utf8")).toBe("fresh");

      // Allow the original sleep to finish if the descendant survived.
      await wait(1_100);
      expect(existsSync(join(dir, "child.txt"))).toBe(false);
      expect(existsSync(join(dir, "parent.txt"))).toBe(false);
    } finally {
      executor.close();
    }
  });

  it("does not start a shell for an already-aborted call", async () => {
    const wrapper = join(dir, "shell");
    writeFileSync(wrapper, '#!/bin/sh\nprintf started > startup.txt\nexec /bin/bash "$@"\n', { mode: 0o700 });
    vi.stubEnv("SHELL", wrapper);
    const shell = new PersistentShell(dir);
    try {
      const result = await shell.send("printf ran > command.txt\n", 1, AbortSignal.abort());
      expect(result).toEqual({ output: "", alive: false, cancelled: true });
      expect(existsSync(join(dir, "startup.txt"))).toBe(false);
      expect(existsSync(join(dir, "command.txt"))).toBe(false);
    } finally {
      shell.close();
    }
  });

  it("cancels while the shell is starting, before sending a command", { timeout: 15_000 }, async () => {
    const wrapper = join(dir, "shell");
    writeFileSync(wrapper, [
      "#!/bin/sh",
      "printf started > startup.txt",
      "while [ ! -e ready.txt ]; do sleep 0.05; done",
      'exec /bin/bash "$@"',
      "",
    ].join("\n"), { mode: 0o700 });
    vi.stubEnv("SHELL", wrapper);

    const executor = new ToolExecutor({ cwd: dir });
    const controller = new AbortController();
    const ready = join(dir, "ready.txt");
    let releaseStartup: ReturnType<typeof setTimeout> | undefined;
    try {
      const original = executor.run(term("printf ran > command.txt\n", 10), controller.signal);
      await waitForMarker(join(dir, "startup.txt"));
      // Let a broken implementation finish instead of timing out the test.
      releaseStartup = setTimeout(() => writeFileSync(ready, ""), 1_500);
      controller.abort();

      expect(await original).toMatchObject({ ok: false, output: expect.stringContaining("cancelled") });
      expect(existsSync(ready)).toBe(false);
      writeFileSync(ready, "");

      const recovery = await executor.run(term("printf ran > recovered.txt\n", 0.3));
      await waitForMarker(join(dir, "recovered.txt"));
      expect(recovery.ok).toBe(true);
      expect(existsSync(join(dir, "command.txt"))).toBe(false);
    } finally {
      clearTimeout(releaseStartup);
      executor.close();
    }
  });

  it("keeps multi-byte characters whole across pipe reads", { timeout: 15_000 }, async () => {
    const shell = new PersistentShell(dir);
    try {
      const lead = "a";
      const syllables = 60_000;
      const result = await shell.send(
        `${JSON.stringify(process.execPath)} -e 'process.stdout.write("${lead}" + String.fromCodePoint(0xac00).repeat(${syllables}) + "\\n")'\n`,
        3,
      );
      expect(result.output).not.toContain("\uFFFD");
      expect(result.output).toContain(lead + "가".repeat(syllables));
    } finally {
      shell.close();
    }
  });
});

it.skipIf(process.platform === "win32")("flushes a trailing incomplete UTF-8 sequence when the terminal exits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "motif-shell-utf8-"));
  const shell = new PersistentShell(dir);
  try {
    const result = await shell.send(
      `exec ${JSON.stringify(process.execPath)} -e 'process.stdout.write(Buffer.from([0x61, 0xe2]))'\n`,
      0.5,
    );
    expect(result.output).toContain("a\uFFFD");
  } finally {
    shell.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const ZSH = "/bin/zsh";
const shells = ["/bin/bash", ...(existsSync(ZSH) ? [ZSH] : [])];

describe.skipIf(process.platform === "win32")("PersistentShell prompt and interrupt", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "motif-shell-prompt-"));
    vi.stubEnv("HOME", dir);
    vi.stubEnv("ZDOTDIR", dir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  // macOS /etc/zshrc sets PS1 after the spawn environment's empty one, and
  // zsh draws it to the pipe at every prompt along with its PROMPT_SP marker:
  // `one\n%  \r \ruser@host dir % `. The rc variant is what prompt frameworks
  // do, setting the prompt again from a precmd hook before every prompt.
  it.skipIf(!existsSync(ZSH)).each([
    ["system startup files only", null],
    ["a ~/.zshrc that sets the prompt in precmd", "precmd() { PROMPT='%n@%m %# '; RPROMPT='%~' }\n"],
  ])("keeps zsh's prompt out of the output with %s", { timeout: 15_000 }, async (_, zshrc) => {
    if (zshrc !== null) writeFileSync(join(dir, ".zshrc"), zshrc);
    vi.stubEnv("SHELL", ZSH);
    const shell = new PersistentShell(dir);
    try {
      expect((await shell.send("echo one\n", 0.5)).output).toBe("one\n");
      expect((await shell.send("false\n", 0.3)).output).toBe("");
    } finally {
      shell.close();
    }
  });

  it("keeps bash's prompt out of the output when ~/.bashrc sets it from PROMPT_COMMAND", { timeout: 15_000 }, async () => {
    writeFileSync(join(dir, ".bashrc"), "PS1='\\u@\\h \\$ '\nPROMPT_COMMAND='PS1=\"\\u@\\h> \"'\n");
    vi.stubEnv("SHELL", "/bin/bash");
    const shell = new PersistentShell(dir);
    try {
      expect((await shell.send("echo one\n", 0.5)).output).toBe("one\n");
      expect((await shell.send("false\n", 0.3)).output).toBe("");
    } finally {
      shell.close();
    }
  });

  // The schema promises tmux control keys. Over a pipe the 0x03 byte
  // interrupted nothing: the sleep ran to the end, and zsh then read the byte
  // as the start of the next command, `command not found: ^Cecho`.
  it.each(shells)("interrupts a running command on C-c and keeps %s usable", { timeout: 20_000 }, async (path) => {
    vi.stubEnv("SHELL", path);
    const shell = new PersistentShell(dir);
    try {
      await shell.send("sleep 30; echo slept\n", 0.5);
      await shell.send("C-c", 0.5);
      const next = await shell.send("echo after-interrupt\n", 0.5);
      expect(next.output).toBe("after-interrupt\n");
      expect(next.alive).toBe(true);

      // With nothing running, C-c must not cost the next command, and text in
      // the same call after it still runs.
      await shell.send("C-c", 0.3);
      expect((await shell.send("echo idle-ok\n", 0.5)).output).toBe("idle-ok\n");
      await shell.send("sleep 30\n", 0.3);
      expect((await shell.send("C-c echo same-call\n", 0.5)).output).toContain("same-call\n");

      // Mid-line, C-c is not an interrupt: the command still runs whole.
      expect((await shell.send('echo "press C-c to quit"\n', 0.5)).output).toMatch(/^press .* to quit\n$/);
    } finally {
      shell.close();
    }
  });
});
