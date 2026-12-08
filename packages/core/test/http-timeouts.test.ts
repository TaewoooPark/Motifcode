/**
 * Node's own HTTP idle timeouts, and why this harness turns them off.
 *
 * The bug this covers is not hypothetical: served locally at roughly 12 tok/s,
 * a single agent step outlived Node's 300 s header timeout and the session
 * ended in `transport_error` while the server was still generating happily.
 *
 * It then came back, which is why the third test below exists. The fix read
 * the global dispatcher at startup — before any request, so before Node had
 * loaded the undici that installs it — found nothing, and returned false into
 * a discarded value. A function that silently does nothing looks exactly like
 * a function that works. The regression test is the ordering, not the swap.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { HttpTransport, TransportError, relaxNodeHttpTimeouts } from "../src/transport.js";

const KEY = Symbol.for("undici.globalDispatcher.1");
const holder = globalThis as unknown as Record<symbol, unknown>;

describe("relaxNodeHttpTimeouts", () => {
  it("replaces the global dispatcher with one that has no idle timeouts", async () => {
    const saved = holder[KEY];
    const seen: unknown[] = [];
    class FakeAgent {
      constructor(opts: unknown) {
        seen.push(opts);
      }
    }
    holder[KEY] = new FakeAgent(undefined);
    try {
      await expect(relaxNodeHttpTimeouts()).resolves.toBe(true);
      // The first entry is our own setup; the call under test made the second.
      expect(seen).toHaveLength(2);
      expect(seen[1]).toEqual({ headersTimeout: 0, bodyTimeout: 0 });
      expect(holder[KEY]).toBeInstanceOf(FakeAgent);
    } finally {
      holder[KEY] = saved;
    }
  });

  it("does not spend a request when a dispatcher is already installed", async () => {
    const saved = holder[KEY];
    const savedFetch = globalThis.fetch;
    class FakeAgent {}
    holder[KEY] = new FakeAgent();
    let called = 0;
    globalThis.fetch = (async () => {
      called += 1;
      return new Response("");
    }) as typeof fetch;
    try {
      await expect(relaxNodeHttpTimeouts()).resolves.toBe(true);
      expect(called).toBe(0);
    } finally {
      globalThis.fetch = savedFetch;
      holder[KEY] = saved;
    }
  });

  it("forces undici to load when the dispatcher is not installed yet", async () => {
    const saved = holder[KEY];
    const savedFetch = globalThis.fetch;
    const seen: unknown[] = [];
    class FakeAgent {
      constructor(opts: unknown) {
        seen.push(opts);
      }
    }
    // Assignment, not `delete`: undici defines the symbol non-configurable, so
    // it cannot be removed once installed. At real startup the property is
    // simply absent, which reads the same way.
    holder[KEY] = undefined;
    let requested: string | undefined;
    // Stands in for Node's lazy loader: the dispatcher exists only once fetch
    // has actually been called. Reading the symbol first finds nothing, which
    // is the bug.
    globalThis.fetch = (async (input: unknown) => {
      requested = String(input);
      holder[KEY] = new FakeAgent(undefined);
      return new Response("");
    }) as typeof fetch;
    try {
      await expect(relaxNodeHttpTimeouts()).resolves.toBe(true);
      // No socket and no name resolution — the load is the only side effect
      // being paid for.
      expect(requested).toMatch(/^data:/);
      expect(seen[1]).toEqual({ headersTimeout: 0, bodyTimeout: 0 });
    } finally {
      globalThis.fetch = savedFetch;
      holder[KEY] = saved;
    }
  });

  it("reports failure rather than throwing when Node has no dispatcher to swap", async () => {
    const saved = holder[KEY];
    const savedFetch = globalThis.fetch;
    holder[KEY] = undefined;
    // A loader that installs nothing: the platform is not the one we know.
    globalThis.fetch = (async () => new Response("")) as typeof fetch;
    try {
      await expect(relaxNodeHttpTimeouts()).resolves.toBe(false);
    } finally {
      globalThis.fetch = savedFetch;
      holder[KEY] = saved;
    }
  });

  it("reports failure rather than throwing when the constructor rejects the options", async () => {
    const saved = holder[KEY];
    class Hostile {
      constructor() {
        throw new Error("nope");
      }
    }
    // An instance whose constructor throws when called again.
    holder[KEY] = Object.create(Hostile.prototype);
    try {
      await expect(relaxNodeHttpTimeouts()).resolves.toBe(false);
    } finally {
      holder[KEY] = saved;
    }
  });
});

/**
 * With Node's body timeout off, the transport's own deadline is the only thing
 * left to end a body that stops arriving. It used to be cleared as soon as the
 * headers came in, so a server that answered and then went quiet left the
 * request pending forever: no error, so no retry, and a session that neither
 * progressed nor failed. These run against a real socket because that is where
 * the body and its abort actually live.
 */
describe("a response body that stops arriving", () => {
  let server: Server | undefined;
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve) ?? resolve(undefined));
    server = undefined;
  });

  async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
    server = createServer((req, res) => {
      req.resume();
      req.on("end", () => handler(req, res));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  }

  const sse = (res: ServerResponse) => res.writeHead(200, { "content-type": "text/event-stream" });
  const thinking = 'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n';
  const req = { messages: [{ role: "user" as const, content: "x" }], tools: [] };

  it("times out a stream that goes quiet after one reasoning chunk", async () => {
    const endpoint = await serve((_req, res) => {
      sse(res);
      res.write(thinking);
    });
    const t = new HttpTransport({ endpoint, model: "m", requestTimeoutMs: 800 });
    const seen: unknown[] = [];
    const err = await t.complete({ ...req, onDelta: (d) => seen.push(d) }).catch((e: unknown) => e);
    expect(TransportError.is(err)).toBe(true);
    expect((err as TransportError).kind).toBe("timeout");
    expect((err as TransportError).retryable).toBe(true);
    expect(seen).toEqual([{ reasoning: "thinking" }]);
  }, 3_000);

  it("times out a JSON body that stops halfway", async () => {
    const endpoint = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"choices":[{"message":{"content":"half');
    });
    const t = new HttpTransport({ endpoint, model: "m", requestTimeoutMs: 800 });
    const err = await t.complete(req).catch((e: unknown) => e);
    expect((err as TransportError).kind).toBe("timeout");
    expect((err as TransportError).retryable).toBe(true);
  }, 3_000);

  it("resets the stream idle watchdog on every chunk, reasoning included", async () => {
    // Five chunks 100 ms apart outlast a 300 ms watchdog only if each one
    // resets it; then the silence trips it, long before the deadline would.
    const endpoint = await serve((_req, res) => {
      sse(res);
      let sent = 0;
      const tick = setInterval(() => {
        res.write(thinking);
        if (++sent === 5) clearInterval(tick);
      }, 100);
      res.on("close", () => clearInterval(tick));
    });
    const t = new HttpTransport({ endpoint, model: "m", requestTimeoutMs: 60_000, streamIdleTimeoutMs: 300 });
    const seen: unknown[] = [];
    const started = Date.now();
    const err = await t.complete({ ...req, onDelta: (d) => seen.push(d) }).catch((e: unknown) => e);
    expect((err as TransportError).kind).toBe("timeout");
    expect((err as TransportError).message).toContain("sent nothing for 300ms");
    expect(seen).toHaveLength(5);
    expect(Date.now() - started).toBeLessThan(2_000);
  }, 3_000);

  it("leaves a slow non-streaming body to the deadline alone", async () => {
    // The tool path does not stream, and its body comes only once the whole
    // completion is done. Silence there is normal, so no watchdog applies.
    const endpoint = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"choices":[{"message":');
      setTimeout(() => res.end('{"content":"done"}}]}'), 400);
    });
    const t = new HttpTransport({ endpoint, model: "m", requestTimeoutMs: 60_000, streamIdleTimeoutMs: 100 });
    await expect(t.complete(req)).resolves.toMatchObject({ content: "done" });
  }, 3_000);

  it("still reports the caller's abort mid-body as aborted, not a timeout", async () => {
    const endpoint = await serve((_req, res) => {
      sse(res);
      res.write(thinking);
    });
    const t = new HttpTransport({ endpoint, model: "m", requestTimeoutMs: 60_000, streamIdleTimeoutMs: 60_000 });
    const ac = new AbortController();
    const err = await t.complete({ ...req, signal: ac.signal, onDelta: () => ac.abort() }).catch((e: unknown) => e);
    expect((err as TransportError).kind).toBe("aborted");
    expect((err as TransportError).retryable).toBe(false);
  }, 3_000);
});
