import { describe, expect, test } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MAX_FRAME_BYTES } from "@seatd/protocol/limits";
import { encodeOutputFrames } from "./output-frames.policy.ts";

const FRAME_HEADER_BYTES = 4;
/** Control bytes JSON writes as six bytes each, so this many are far past one frame. */
const CONTROL_UNIT_COUNT = 60_000;
/** Each of the two runs, replacement characters then emoji, is far past one frame on its own. */
const RUN_UNIT_COUNT = 50_000;
/** The first UTF-16 unit of the low halves of surrogate pairs, and the one past the last. */
const LOW_SURROGATE_FIRST = 0xdc_00;
const SURROGATE_END = 0xe0_00;

/** What a client reads from the frames: each decoded alone, with what its decoding showed. */
interface DecodedOutput {
  /** The payloads, in order. */
  readonly payloads: JsonObject[];
  /** The largest payload any frame carries, its header left out. */
  readonly largestPayloadBytes: number;
  /** How many frames each frame decoded to. A frame that is whole decodes to exactly one. */
  readonly decodedCounts: ReadonlySet<number>;
}

/** The frames as a client reads them: each decodes alone, and their `data` joins in order. */
function decodedFrames(frames: readonly Uint8Array[]): DecodedOutput {
  const payloads: JsonObject[] = [];
  const decodedCounts = new Set<number>();
  let largestPayloadBytes = 0;
  for (const frame of frames) {
    largestPayloadBytes = Math.max(largestPayloadBytes, frame.byteLength - FRAME_HEADER_BYTES);
    const outcome = new FrameDecoder().push(frame);
    decodedCounts.add(outcome.frames.length);
    const [only] = outcome.frames;
    if (only === undefined || only.kind !== "payload" || !isJsonObjectValue(only.payload)) {
      throw new Error("an output frame did not decode on its own");
    }
    payloads.push(only.payload);
  }
  return { payloads, largestPayloadBytes, decodedCounts };
}

function framesOf(seat: string, text: string): readonly Uint8Array[] {
  const encoded = encodeOutputFrames(seat, text);
  if (!encoded.ok) {
    throw new Error(`output did not encode: ${encoded.error.byteLength} bytes`);
  }
  return encoded.value;
}

/** The `data` an output frame carries, which is text. */
function dataOf(frame: JsonObject): string {
  const { data: text } = frame;
  if (typeof text !== "string") {
    throw new Error("an output frame carries no text in its data");
  }
  return text;
}

function joinedData(frames: readonly JsonObject[]): string {
  return frames.map(dataOf).join("");
}

describe("output frames", () => {
  test("only the last frame stamps the completed paint's mouse coordinates", () => {
    const metadata = { col: 50, row: 30, mouseEncoding: "sgr" } as const;
    const text = "\u0001".repeat(CONTROL_UNIT_COUNT);
    const encoded = encodeOutputFrames("agent-1", text, { viewportInput: metadata });
    if (!encoded.ok) {
      throw new Error("the paint did not fit output frames");
    }
    const output = decodedFrames(encoded.value);
    expect(output.largestPayloadBytes).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(joinedData(output.payloads)).toBe(text);
    expect(output.payloads.slice(0, -1).every((frame) => frame.viewportInput === undefined)).toBe(true);
    expect(output.payloads.at(-1)?.viewportInput).toEqual(metadata);
    expect(output.payloads[0]?.viewportPaint).toBe("start");
    expect(output.payloads.at(-1)?.viewportPaint).toBe("end");
    expect(output.payloads.slice(1, -1).every((frame) => frame.viewportPaint === undefined)).toBe(true);
  });
  test("text that fits one frame is one ordinary output frame", () => {
    const output = decodedFrames(framesOf("agent-1", "hello"));
    expect(output.largestPayloadBytes).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(output.decodedCounts).toEqual(new Set([1]));
    expect(output.payloads).toEqual([{ type: "event", event: "output", seat: "agent-1", data: "hello" }]);
  });

  test("empty text is still one frame", () => {
    const output = decodedFrames(framesOf("agent-1", ""));
    expect(output.largestPayloadBytes).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(output.decodedCounts).toEqual(new Set([1]));
    expect(joinedData(output.payloads)).toBe("");
  });

  test("a read of control bytes past the frame cap streams across frames and joins back whole", () => {
    // JSON writes each of these as six bytes, so they are far past one frame.
    const text = "\u0001".repeat(CONTROL_UNIT_COUNT);
    const output = decodedFrames(framesOf("agent-1", text));
    expect(output.largestPayloadBytes).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(output.decodedCounts).toEqual(new Set([1]));
    expect(output.payloads.length).toBeGreaterThan(1);
    for (const frame of output.payloads) {
      expect(frame).toMatchObject({ type: "event", event: "output", seat: "agent-1" });
    }
    expect(joinedData(output.payloads)).toBe(text);
  });

  test("replacement characters and astral text split between code points, never inside a pair", () => {
    const text = `${"�".repeat(RUN_UNIT_COUNT)}${"😀".repeat(RUN_UNIT_COUNT)}`;
    const output = decodedFrames(framesOf("agent-1", text));
    expect(output.largestPayloadBytes).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(output.decodedCounts).toEqual(new Set([1]));
    expect(output.payloads.length).toBeGreaterThan(1);
    for (const frame of output.payloads) {
      const first = dataOf(frame).charCodeAt(0);
      // No piece opens on the low half of a pair.
      expect(first >= LOW_SURROGATE_FIRST && first < SURROGATE_END).toBe(false);
    }
    expect(joinedData(output.payloads)).toBe(text);
  });
});
