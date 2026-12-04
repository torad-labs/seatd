import { expect, test } from "bun:test";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const CHUNK_COUNT = 6;
const CHUNK_SIZE = 1024;
const FILL_BYTE = 0x41;
const NEWLINE_BYTE = 0x0a;
const SPLIT_OFFSET = 20;

function outputOf(chunk: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller: ReadableStreamDefaultController<Uint8Array>): void {
      controller.enqueue(chunk);
      controller.close();
    },
  });
}

test("a child ending mid-line flushes its trailing line to onLine and cannot join to synthetic or next lines", async () => {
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

  await relay.attach(outputOf(encoder.encode('{"session_id":"trailing"}')));
  relay.insertLine("X");
  expect(written).toBe('{"session_id":"trailing"}\nX\n');
  expect(relay.sessionId()).toBe("trailing");

  await relay.attach(outputOf(encoder.encode('{"session_id":"next"}\n')));
  expect(lines).toEqual(['{"session_id":"trailing"}', '{"session_id":"next"}']);
});

test("honors async stdout backpressure and waits for all chunks to drain before attach resolves", async () => {
  let readsIssued = 0;
  let writesCompleted = 0;
  let maxLead = 0;
  const written: Uint8Array[] = [];
  const relay = createStdoutRelay(async (bytes: Uint8Array): Promise<void> => {
    await Bun.sleep(2);
    written.push(bytes);
    writesCompleted += 1;
  });

  async function* burst(): AsyncGenerator<Uint8Array> {
    for (let index = 0; index < CHUNK_COUNT; index += 1) {
      readsIssued += 1;
      maxLead = Math.max(maxLead, readsIssued - writesCompleted);
      const chunk = new Uint8Array(CHUNK_SIZE).fill(FILL_BYTE);
      chunk[CHUNK_SIZE - 1] = NEWLINE_BYTE;
      yield chunk;
      await Promise.resolve();
    }
  }

  await relay.attach(burst());
  expect(writesCompleted).toBe(CHUNK_COUNT);
  expect(maxLead).toBe(1);
  const totalBytes = written.reduce((sum, part) => sum + part.length, 0);
  expect(totalBytes).toBe(CHUNK_COUNT * CHUNK_SIZE);
});

test("keeps registered synthetic control_response frames from Desktop in any key order, yet reads them as the program's", async () => {
  const lines: string[] = [];
  const written: string[] = [];
  const relay = createStdoutRelay(
    (bytes: Uint8Array): void => {
      written.push(decoder.decode(bytes));
    },
    {
      onLine: (line: string): void => {
        lines.push(line);
      },
    },
  );

  relay.absorbResponse("seatd-pipe-replay-1");
  relay.absorbResponse("seatd-pipe-replay-2");
  const syntheticFirst =
    '{"type":"control_response","response":{"subtype":"success","request_id":"seatd-pipe-replay-1","response":{}}}';
  const syntheticReordered =
    '{"response":{"request_id":"seatd-pipe-replay-2","subtype":"success","response":{}},"type":"control_response"}';
  const realResponse =
    '{"type":"control_response","response":{"subtype":"success","request_id":"desktop-real-1","response":{}}}';

  async function* stream(): AsyncGenerator<Uint8Array> {
    await Promise.resolve();
    yield encoder.encode(`${syntheticFirst.slice(0, SPLIT_OFFSET)}`);
    yield encoder.encode(`${syntheticFirst.slice(SPLIT_OFFSET)}\n${syntheticReordered}\n${realResponse}\n`);
  }

  await relay.attach(stream());
  expect(written.join("")).toBe(`${realResponse}\n`);
  // The program did answer both: whoever tracks what it has open must see those answers, or it keeps them open.
  expect(lines).toEqual([syntheticFirst, syntheticReordered, realResponse]);
});

/** The program's output as a pipe hands it over: in pieces of `size` bytes, whatever line they fall in. */
function piecesOf(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller: ReadableStreamDefaultController<Uint8Array>): void {
      for (let at = 0; at < bytes.length; at += size) {
        controller.enqueue(bytes.subarray(at, at + size));
      }
      controller.close();
    },
  });
}

const PIPE_PIECE_BYTES = 65_536;
/** A brief longer than the launcher used to hold: past it a line went on to Desktop unread. */
const LONG_BRIEF_CHARS = 600_000;

test("a line the launcher is asked about is asked about whole, however long it is and however the pipe cuts it", async () => {
  const asked: string[] = [];
  let written = "";
  const relay = createStdoutRelay(
    (bytes: Uint8Array): void => {
      written += decoder.decode(bytes);
    },
    {
      takeLine: (line: string): boolean => {
        asked.push(line);
        return line.includes('"kept"');
      },
    },
  );
  const kept = JSON.stringify({ kind: "kept", brief: "b".repeat(LONG_BRIEF_CHARS) });
  const passed = JSON.stringify({ kind: "passed", brief: "p".repeat(LONG_BRIEF_CHARS) });

  await relay.attach(piecesOf(encoder.encode(`${kept}\n${passed}\nafter\n`), PIPE_PIECE_BYTES));

  expect(asked).toEqual([kept, passed, "after"]);
  expect(written).toBe(`${passed}\nafter\n`);
});

test("while only an answer is awaited, a line too long to be one goes on to Desktop before it is whole", async () => {
  const sizes: number[] = [];
  const relay = createStdoutRelay((bytes: Uint8Array): void => {
    sizes.push(bytes.length);
  });
  relay.absorbResponse("answer-1");
  const line = encoder.encode(`${"s".repeat(LONG_BRIEF_CHARS)}\n`);

  await relay.attach(piecesOf(line, PIPE_PIECE_BYTES));

  expect(sizes.length).toBeGreaterThan(1);
  expect(sizes.reduce((total, size) => total + size, 0)).toBe(line.length);
});

test("updates sessionId and takeSessionIdSaid on authoritative main-session frames and ignores sidechain, subagent, and conversation_reset frames", async () => {
  const relay = createStdoutRelay(() => undefined, { initialSessionId: "old-id" });
  const frames = [
    '{"type":"system","subtype":"init","session_id":"old-id"}',
    '{"type":"system","subtype":"init","session_id":"cleared-id"}',
    '{"type":"result","subtype":"success","parent_tool_use_id":"toolu_1","session_id":"subagent-id"}',
    '{"type":"result","subtype":"success","isSidechain":true,"session_id":"sidechain-id"}',
    '{"type":"assistant","session_id":"other-non-authoritative"}',
    '{"type":"conversation_reset","new_conversation_id":"ui-bridge-uuid","session_id":"other-reset-id","trigger":"clear"}',
  ].join("\n");

  await relay.attach(outputOf(encoder.encode(`${frames}\n`)));

  expect(relay.sessionId()).toBe("cleared-id");
  const said = relay.takeSessionIdSaid();
  expect(said?.id).toBe("cleared-id");
  expect([...(said?.priorIds ?? [])]).toEqual(["old-id"]);
  expect(relay.takeSessionIdSaid()).toBeUndefined();
});
