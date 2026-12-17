import { expect, test } from "bun:test";
import { createJsonRpcChild } from "../_jsonrpc-child.ts";
import { stringField } from "../acp/acp-json.policy.ts";
import { jsonRpcChannelContract } from "../jsonrpc-channel.contract.ts";
import { createCodexChannel } from "./codex-channel.adapter.ts";

const FAST_TIMEOUT_MS = 25;
const ERROR_CODE_REFUSED = -32_601;
const SAMPLE_NUMERIC_RESULT = 42;
/** Lines Codex wrote that nobody has taken yet. */
const BUFFERED_LINES = 3;

jsonRpcChannelContract("Codex", (options: { readonly requestTimeoutMs: number }) => {
  const child = createJsonRpcChild();
  const connection = createCodexChannel({
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    exited: child.exited,
    requestTimeoutMs: options.requestTimeoutMs,
    close: (): void => child.stop(),
  });
  return { connection, child };
});

interface ChannelFixture {
  readonly connection: ReturnType<typeof createCodexChannel>;
  readonly stdout: Promise<ReadableStreamDefaultController<Uint8Array>>;
  readonly errors: string[];
  closeCount(): number;
}

function openChannel(options: {
  readonly stdin: Pick<Bun.FileSink, "write" | "flush">;
  readonly requestTimeoutMs?: number | undefined;
}): ChannelFixture {
  const opened = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const errors: string[] = [];
  const counts = { closed: 0 };
  const connection = createCodexChannel({
    stdin: options.stdin,
    stdout: new ReadableStream<Uint8Array>({
      start: (controller: ReadableStreamDefaultController<Uint8Array>): void => opened.resolve(controller),
    }),
    stderr: new ReadableStream<Uint8Array>({
      start: (controller: ReadableStreamDefaultController<Uint8Array>): void => controller.close(),
    }),
    exited: Promise.withResolvers<number>().promise,
    requestTimeoutMs: options.requestTimeoutMs,
    close: (): void => {
      counts.closed += 1;
    },
    onError: (line: string): void => {
      errors.push(line);
    },
  });
  return { connection, stdout: opened.promise, errors, closeCount: (): number => counts.closed };
}

test("a broken stdout stream ends pending requests and the incoming iterator", async () => {
  const fixture = openChannel({ stdin: { write: (): number => 0, flush: (): number => 0 } });
  const pending = fixture.connection.request("turn/start", {});
  const incoming = fixture.connection.incoming()[Symbol.asyncIterator]();
  const stdout = await fixture.stdout;
  stdout.error(new Error("stdout read failed"));
  expect(await pending).toEqual({ kind: "ended" });
  expect((await incoming.next()).done).toBe(true);
});

test("serializes concurrent stdin write and flush calls so frames never interleave", async () => {
  const events: string[] = [];
  const firstWrite = Promise.withResolvers<number>();
  const firstFlush = Promise.withResolvers<number>();
  const secondFlush = Promise.withResolvers<void>();
  let writeSeq = 0;
  let flushSeq = 0;
  const fixture = openChannel({
    stdin: {
      write: (): number | Promise<number> => {
        writeSeq += 1;
        const seq = writeSeq;
        events.push(`write:${seq}`);
        if (seq === 1) {
          return firstWrite.promise;
        }
        return 1;
      },
      flush: (): number | Promise<number> => {
        flushSeq += 1;
        const seq = flushSeq;
        events.push(`flush:${seq}`);
        if (seq === 1) {
          return firstFlush.promise;
        }
        secondFlush.resolve();
        return 0;
      },
    },
  });
  fixture.connection.notify("one", {});
  fixture.connection.notify("two", {});
  await Promise.resolve();
  await Promise.resolve();
  expect(events).toEqual(["write:1"]);
  firstWrite.resolve(1);
  await Promise.resolve();
  await Promise.resolve();
  expect(events).toEqual(["write:1", "flush:1"]);
  firstFlush.resolve(0);
  await secondFlush.promise;
  expect(events).toEqual(["write:1", "flush:1", "write:2", "flush:2"]);
  fixture.connection.close();
});

test("a stdin write failure settles pending RPCs immediately and reports the error", async () => {
  const fixture = openChannel({
    stdin: {
      write: (): Promise<number> => Promise.reject(new Error("broken transport")),
      flush: (): number => 0,
    },
  });
  const pending = fixture.connection.request("initialize", {});
  const incoming = fixture.connection.incoming()[Symbol.asyncIterator]();
  expect(await pending).toEqual({ kind: "ended" });
  expect((await incoming.next()).done).toBe(true);
  expect(fixture.errors.some((line) => line.includes("broken transport"))).toBe(true);
});

test("close() settles pending RPCs and incoming readers immediately without waiting for stdout EOF", async () => {
  const fixture = openChannel({ stdin: { write: (): number => 0, flush: (): number => 0 } });
  const pending = fixture.connection.request("thread/read", { threadId: "t-1" });
  const incoming = fixture.connection.incoming()[Symbol.asyncIterator]();
  fixture.connection.close();
  fixture.connection.close();
  expect(await pending).toEqual({ kind: "ended" });
  expect((await incoming.next()).done).toBe(true);
  expect(fixture.closeCount()).toBe(1);
});

test("an unanswered RPC times out, records the reason, settles ended, and closes the channel", async () => {
  const fixture = openChannel({
    stdin: { write: (): number => 0, flush: (): number => 0 },
    requestTimeoutMs: FAST_TIMEOUT_MS,
  });
  const answer = await fixture.connection.request("initialize", {});
  expect(answer).toEqual({ kind: "ended" });
  expect(fixture.closeCount()).toBe(1);
  expect(fixture.connection.lastWords()).toContain('RPC "initialize" timed out');
  expect(fixture.errors.some((line) => line.includes('RPC "initialize" timed out'))).toBe(true);
});

test("accepts null and primitive JSON-RPC result values instead of classifying them as refused", async () => {
  const encoder = new TextEncoder();
  const fixture = openChannel({ stdin: { write: (): number => 0, flush: (): number => 0 } });
  const stdout = await fixture.stdout;
  const reqNull = fixture.connection.request("a", {});
  const reqBool = fixture.connection.request("b", {});
  const reqString = fixture.connection.request("c", {});
  const reqNumber = fixture.connection.request("d", {});
  const reqError = fixture.connection.request("e", {});
  const frames = [
    { jsonrpc: "2.0", id: 1, result: null },
    { jsonrpc: "2.0", id: 2, result: true },
    { jsonrpc: "2.0", id: 3, result: "ok" },
    { jsonrpc: "2.0", id: 4, result: SAMPLE_NUMERIC_RESULT },
    { jsonrpc: "2.0", id: 5, error: { code: ERROR_CODE_REFUSED, message: "missing method" } },
  ];
  stdout.enqueue(encoder.encode(`${frames.map((frame) => JSON.stringify(frame)).join("\n")}\n`));
  expect(await reqNull).toEqual({ kind: "result", result: {} });
  expect(await reqBool).toEqual({ kind: "result", result: {} });
  expect(await reqString).toEqual({ kind: "result", result: {} });
  expect(await reqNumber).toEqual({ kind: "result", result: {} });
  expect(await reqError).toEqual({
    kind: "refused",
    code: ERROR_CODE_REFUSED,
    message: "missing method",
  });
  fixture.connection.close();
});

/** Codex's stdout carrying `count` notifications, read into the channel before anyone takes them. */
async function channelHolding(count: number): Promise<ChannelFixture> {
  const fixture = openChannel({ stdin: { write: (): number => 0, flush: (): number => 0 } });
  const stdout = await fixture.stdout;
  const lines = Array.from({ length: count }, (_, seq) =>
    JSON.stringify({ jsonrpc: "2.0", method: `note/${seq}` }),
  );
  stdout.enqueue(new TextEncoder().encode(`${lines.join("\n")}\n`));
  // A request answered after the notifications proves the channel has read every line before it.
  const marker = fixture.connection.request("marker", {});
  stdout.enqueue(new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })}\n`));
  await marker;
  return fixture;
}

test("a channel the session closed hands out none of the lines it had read, so none reaches a later Codex", async () => {
  const fixture = await channelHolding(BUFFERED_LINES);
  fixture.connection.close();
  const incoming = fixture.connection.incoming()[Symbol.asyncIterator]();

  expect((await incoming.next()).done).toBe(true);
});

test("a stdout that ends on its own still hands out every line it carried, in order", async () => {
  const fixture = await channelHolding(BUFFERED_LINES);
  (await fixture.stdout).close();
  const methods: string[] = [];
  for await (const line of fixture.connection.incoming()) {
    methods.push(stringField(line, "method") ?? "");
  }

  expect(methods).toEqual(Array.from({ length: BUFFERED_LINES }, (_, seq) => `note/${seq}`));
  fixture.connection.close();
});
