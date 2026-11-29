import { expect, test } from "bun:test";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";

function outputOf(chunk: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller: ReadableStreamDefaultController<Uint8Array>): void {
      controller.enqueue(chunk);
      controller.close();
    },
  });
}

test("a child ending mid-line cannot join its fragment to a synthetic line or the next child", async () => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const lines: string[] = [];
  let written = "";
  const relay = createStdoutRelay(
    (bytes: Uint8Array): void => {
      written += decoder.decode(bytes);
    },
    {
      onLine: (line: string): void => {
        lines.push(line);
      },
    },
  );

  await relay.attach(outputOf(encoder.encode("abc")));
  relay.insertLine("X");
  expect(written).toBe("abc\nX\n");

  await relay.attach(outputOf(encoder.encode('{"session_id":"next"}\n')));
  expect(relay.sessionId()).toBe("next");
  expect(lines).toEqual(['{"session_id":"next"}']);
});
