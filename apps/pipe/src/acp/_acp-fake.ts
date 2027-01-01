import { createAsyncQueue } from "./_acp-fake-queue.ts";

import type { JsonRecord } from "./acp.types.ts";

import { isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";

// In-memory edge harness: fakes `agy`, the Desktop line stream, transcript storage, session records, and the clock.

interface LineStream {
  readonly iterable: AsyncIterable<string>;
  push(line: JsonRecord): void;
  /** A line exactly as written, JSON or not. */
  pushText(text: string): void;
  end(): void;
}

function createLineStream(): LineStream {
  const queue = createAsyncQueue<string>();
  return {
    push: (line: JsonRecord): void => queue.push(JSON.stringify(line)),
    pushText: queue.push,
    end: queue.end,
    iterable: queue.iterable,
  };
}

function findControlReply(emitted: readonly JsonRecord[], requestId: string): JsonRecord | undefined {
  return emitted.find(
    (line) =>
      stringField(line, "type") === "control_response" &&
      stringField(recordField(line, "response"), "request_id") === requestId,
  );
}

function parsedRecord(raw: string | undefined): JsonRecord | undefined {
  if (raw !== undefined) {
    const parsed: unknown = JSON.parse(raw);
    if (isJsonRecord(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

/** The JSON record on `line`, or a failed test. */
function recordOf(line: string): JsonRecord {
  const record = parsedRecord(line);
  if (record === undefined) {
    throw new Error("the relay line is not a JSON record");
  }
  return record;
}

/** What Desktop is told of each message it sent, as `state:uuid`, in order. */
function lifecycleOf(emitted: readonly JsonRecord[]): readonly string[] {
  return emitted
    .filter((frame) => stringField(frame, "type") === "command_lifecycle")
    .map((frame) => `${stringField(frame, "state")}:${stringField(frame, "command_uuid")}`);
}

function controlLine(requestId: string, request: JsonRecord): JsonRecord {
  return wireObject([
    ["type", "control_request"],
    ["request_id", requestId],
    ["request", request],
  ]);
}

export type { LineStream };
export { controlLine, createLineStream, findControlReply, lifecycleOf, parsedRecord, recordOf };
