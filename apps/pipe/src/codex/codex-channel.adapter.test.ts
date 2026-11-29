import { expect, test } from "bun:test";
import { createCodexChannel } from "./codex-channel.adapter.ts";

test("a broken stdout stream ends pending requests and the incoming iterator", async () => {
  const opened = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const connection = createCodexChannel({
    stdin: { write: (): number => 0, flush: (): number => 0 },
    stdout: new ReadableStream<Uint8Array>({
      start: (controller: ReadableStreamDefaultController<Uint8Array>): void => opened.resolve(controller),
    }),
    stderr: new ReadableStream<Uint8Array>({
      start: (controller: ReadableStreamDefaultController<Uint8Array>): void => controller.close(),
    }),
    close: (): void => undefined,
  });
  const pending = connection.request("turn/start", {});
  const incoming = connection.incoming()[Symbol.asyncIterator]();
  const stdout = await opened.promise;
  stdout.error(new Error("stdout read failed"));
  expect(await pending).toEqual({ kind: "ended" });
  expect((await incoming.next()).done).toBe(true);
});
