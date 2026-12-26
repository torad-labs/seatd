import { expect, test } from "bun:test";
import { childHasRead } from "../_jsonrpc-channel-waits.ts";
import { createJsonRpcChild } from "../_jsonrpc-child.ts";
import { stringField } from "../acp/acp-json.policy.ts";
import { jsonRpcChannelContract } from "../jsonrpc-channel.contract.ts";
import { createCodexChannel } from "./codex-channel.adapter.ts";

const FAST_TIMEOUT_MS = 25;
const SEVERAL_TIMEOUTS_MS = 100;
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

test("a slow write and flush keep concurrent notifications in separate ordered frames", async () => {
  const child = createJsonRpcChild();
  const canWrite = Promise.withResolvers<void>();
  const canFlush = Promise.withResolvers<void>();
  const flushing = Promise.withResolvers<void>();
  const fixture = openChannel({
    stdin: {
      async write(bytes: Parameters<typeof child.stdin.write>[0]): Promise<number> {
        await canWrite.promise;
        return child.stdin.write(bytes);
      },
      async flush(): Promise<number> {
        const sent = child.stdin.flush();
        flushing.resolve();
        await canFlush.promise;
        return sent;
      },
    },
  });
  fixture.connection.notify("one", {});
  fixture.connection.notify("two", {});
  await Bun.sleep(0);
  expect(child.received()).toEqual([]);
  canWrite.resolve();
  await flushing.promise;
  await Bun.sleep(0);
  child.drain();
  expect(child.received().map(({ method }) => method)).toEqual(["one"]);
  canFlush.resolve();
  await childHasRead(child, 2);
  expect(child.received()).toEqual([
    { jsonrpc: "2.0", method: "one", params: {} },
    { jsonrpc: "2.0", method: "two", params: {} },
  ]);
  fixture.connection.close();
  child.stop();
});

test("a broken reader or writer ends both RPCs and incoming reads, and names the broken pipe", async () => {
  const error = "broken transport";
  for (const [edge, method, words] of [
    ["stdout", "turn/start", `stdout read failed: ${error}`],
    ["stdin", "initialize", `stdin write failed: ${error}`],
  ] as const) {
    const fixture = openChannel({
      stdin: {
        write: (): Promise<number> => {
          if (edge === "stdin") {
            return Promise.reject(new Error(error));
          }
          return Promise.resolve(0);
        },
        flush: (): number => 0,
      },
    });
    const pending = fixture.connection.request(method, {});
    const incoming = fixture.connection.incoming()[Symbol.asyncIterator]().next();
    if (edge === "stdout") {
      (await fixture.stdout).error(new Error(error));
    }
    expect(await pending, edge).toEqual({ kind: "ended" });
    expect((await incoming).done, edge).toBe(true);
    expect(fixture.errors, edge).toContainEqual(expect.stringContaining(words));
    expect(fixture.connection.lastWords(), edge).toContain(words);
    expect(await fixture.connection.request(method, {}), edge).toEqual({ kind: "ended" });
  }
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

test("a request is not timed out while what Codex asked waits for the person, and is once that is over", async () => {
  const fixture = openChannel({
    stdin: { write: (): number => 0, flush: (): number => 0 },
    requestTimeoutMs: FAST_TIMEOUT_MS,
  });
  const stdout = await fixture.stdout;
  const asked = { jsonrpc: "2.0", id: "ask-1", method: "mcpServer/elicitation/request", params: {} };
  stdout.enqueue(new TextEncoder().encode(`${JSON.stringify(asked)}\n`));
  await fixture.connection.incoming()[Symbol.asyncIterator]().next();
  const opened = fixture.connection.request("thread/start", {});
  await Bun.sleep(SEVERAL_TIMEOUTS_MS);
  expect(fixture.closeCount()).toBe(0);

  fixture.connection.respond("ask-1", { action: "accept" });
  expect(await opened).toEqual({ kind: "ended" });
  expect(fixture.connection.lastWords()).toContain('RPC "thread/start" timed out');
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

test("only explicit close discards buffered notifications; EOF still drains them in order", async () => {
  for (const end of ["close", "EOF"]) {
    const fixture = await channelHolding(BUFFERED_LINES);
    const pending = fixture.connection.request("thread/read", { threadId: "t-1" });
    if (end === "close") {
      fixture.connection.close();
      fixture.connection.close();
    } else {
      (await fixture.stdout).close();
    }
    expect(await pending, end).toEqual({ kind: "ended" });
    const methods: string[] = [];
    for await (const line of fixture.connection.incoming()) {
      methods.push(stringField(line, "method") ?? "");
    }
    const expected: string[] = [];
    if (end === "EOF") {
      expected.push(...Array.from({ length: BUFFERED_LINES }, (_, seq) => `note/${seq}`));
    }
    expect(methods, end).toEqual(expected);
    fixture.connection.close();
    expect(fixture.closeCount(), end).toBe(1);
  }
});
