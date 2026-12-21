import { expect, test } from "bun:test";
import { PipeLineFramer } from "./pipe-line-framer.ts";
import { decodeOutputFrameBytes } from "./pipe-stream-v2.ts";
import type { PipeFramerTimer, PipeOutputFrameBody } from "./pipe-stream-v2.types.ts";

const QUIET_MS = 100;
const HALF_QUIET_MS = 50;
const SMALL_LIMIT = 8;
const EMOJI_LIMIT = 10;
const NUL_COUNT = 12_000;
const HIGH_BYTE_A = 0xff;
const HIGH_BYTE_B = 0xfe;
const HIGH_BYTE_C = 0x80;
const LINE_FEED = 0x0a;
const BOM_0 = 0xef;
const BOM_1 = 0xbb;
const BOM_2 = 0xbf;
const LETTER_H = 0x68;
const LETTER_I = 0x69;
const textEncoder = new TextEncoder();

interface ManualFramerTimer extends PipeFramerTimer {
  advance(milliseconds: number): void;
  pendingCount(): number;
}

function nextDueEntry(
  scheduled: readonly { readonly id: number; readonly at: number; fire(): void }[],
  until: number,
): { readonly id: number; readonly at: number; fire(): void } | undefined {
  const [first] = scheduled
    .filter((entry) => entry.at <= until)
    .sort((firstEntry, secondEntry) => firstEntry.at - secondEntry.at || firstEntry.id - secondEntry.id);
  return first;
}

function createManualFramerTimer(): ManualFramerTimer {
  let now = 0;
  let nextId = 0;
  let scheduled: { readonly id: number; readonly at: number; fire(): void }[] = [];
  return {
    after: (milliseconds: number, fire: () => void): (() => void) => {
      nextId += 1;
      const entry = { id: nextId, at: now + milliseconds, fire };
      scheduled.push(entry);
      return (): void => {
        scheduled = scheduled.filter((candidate) => candidate !== entry);
      };
    },
    pendingCount: (): number => scheduled.length,
    advance: (milliseconds: number): void => {
      const until = now + milliseconds;
      let due = nextDueEntry(scheduled, until);
      while (due !== undefined) {
        const firing = due;
        scheduled = scheduled.filter((entry) => entry !== firing);
        now = firing.at;
        firing.fire();
        due = nextDueEntry(scheduled, until);
      }
      now = until;
    },
  };
}

function reconstruct(frames: readonly PipeOutputFrameBody[]): Uint8Array {
  const chunks = frames.map((frame) => decodeOutputFrameBytes(frame));
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

test("PipeLineFramer preserves LF at frame end and passes CR untouched", () => {
  const timer = createManualFramerTimer();
  const frames: PipeOutputFrameBody[] = [];
  const framer = new PipeLineFramer({
    descriptor: "stdout",
    timer,
    quietFlushMs: QUIET_MS,
    onFrame: (body: PipeOutputFrameBody): void => {
      frames.push(body);
    },
  });
  const raw = textEncoder.encode("10%\r50%\r100%\ndone\r\n");
  framer.push(raw);
  framer.close();
  expect(frames).toEqual([
    { kind: "output", descriptor: "stdout", text: "10%\r50%\r100%\n" },
    { kind: "output", descriptor: "stdout", text: "done\r\n" },
  ]);
  expect(reconstruct(frames)).toEqual(raw);
  expect(timer.pendingCount()).toBe(0);
});

test("PipeLineFramer flushes unfinished prompt bytes as partial: true after quiet period and resets on activity", () => {
  const timer = createManualFramerTimer();
  const frames: PipeOutputFrameBody[] = [];
  const framer = new PipeLineFramer({
    descriptor: "stdout",
    timer,
    quietFlushMs: QUIET_MS,
    onFrame: (body: PipeOutputFrameBody): void => {
      frames.push(body);
    },
  });
  framer.push(textEncoder.encode("Pass"));
  timer.advance(HALF_QUIET_MS);
  expect(frames).toEqual([]);
  framer.push(textEncoder.encode("word: "));
  timer.advance(HALF_QUIET_MS);
  expect(frames).toEqual([]);
  timer.advance(HALF_QUIET_MS);
  expect(frames).toEqual([{ kind: "output", descriptor: "stdout", text: "Password: ", partial: true }]);
  expect(timer.pendingCount()).toBe(0);
  framer.push(textEncoder.encode("ok\n"));
  framer.close();
  expect(frames).toEqual([
    { kind: "output", descriptor: "stdout", text: "Password: ", partial: true },
    { kind: "output", descriptor: "stdout", text: "ok\n" },
  ]);
  expect(new TextDecoder().decode(reconstruct(frames))).toBe("Password: ok\n");
});

test("PipeLineFramer flushes unfinished trailing bytes as partial: true on close without waiting for quiet timer", () => {
  const timer = createManualFramerTimer();
  const frames: PipeOutputFrameBody[] = [];
  const framer = new PipeLineFramer({
    descriptor: "stderr",
    timer,
    quietFlushMs: QUIET_MS,
    onFrame: (body: PipeOutputFrameBody): void => {
      frames.push(body);
    },
  });
  framer.push(textEncoder.encode("Continue? [y/N] "));
  expect(timer.pendingCount()).toBe(1);
  framer.close();
  expect(timer.pendingCount()).toBe(0);
  expect(frames).toEqual([{ kind: "output", descriptor: "stderr", text: "Continue? [y/N] ", partial: true }]);
});

test("PipeLineFramer splits oversize lines into partial: true pieces and keeps final LF piece non-partial", () => {
  const timer = createManualFramerTimer();
  const frames: PipeOutputFrameBody[] = [];
  const framer = new PipeLineFramer({
    descriptor: "stdout",
    timer,
    maxFrameBytes: SMALL_LIMIT,
    quietFlushMs: QUIET_MS,
    onFrame: (body: PipeOutputFrameBody): void => {
      frames.push(body);
    },
  });
  const raw = textEncoder.encode("abcdefghijk\n");
  framer.push(raw);
  framer.close();
  expect(frames).toEqual([
    { kind: "output", descriptor: "stdout", text: "abcdefgh", partial: true },
    { kind: "output", descriptor: "stdout", text: "ijk\n" },
  ]);
  expect(reconstruct(frames)).toEqual(raw);
});

test("PipeLineFramer splits multi-byte UTF-8 on character boundaries when possible", () => {
  const timer = createManualFramerTimer();
  const frames: PipeOutputFrameBody[] = [];
  const framer = new PipeLineFramer({
    descriptor: "stdout",
    timer,
    maxFrameBytes: EMOJI_LIMIT,
    quietFlushMs: QUIET_MS,
    onFrame: (body: PipeOutputFrameBody): void => {
      frames.push(body);
    },
  });
  const raw = textEncoder.encode("😀😀😀\n");
  framer.push(raw);
  framer.close();
  expect(frames).toEqual([
    { kind: "output", descriptor: "stdout", text: "😀😀", partial: true },
    { kind: "output", descriptor: "stdout", text: "😀\n" },
  ]);
  expect(reconstruct(frames)).toEqual(raw);
});

test("PipeLineFramer preserves arbitrary non-UTF-8 binary bytes, BOM bytes, and heavy control bytes losslessly", () => {
  const timer = createManualFramerTimer();
  const frames: PipeOutputFrameBody[] = [];
  const framer = new PipeLineFramer({
    descriptor: "stdout",
    timer,
    quietFlushMs: QUIET_MS,
    onFrame: (body: PipeOutputFrameBody): void => {
      frames.push(body);
    },
  });
  const binaryLine = Uint8Array.of(HIGH_BYTE_A, HIGH_BYTE_B, HIGH_BYTE_C, LINE_FEED);
  const bomLine = Uint8Array.of(BOM_0, BOM_1, BOM_2, LETTER_H, LETTER_I, LINE_FEED);
  const nuls = new Uint8Array(NUL_COUNT);
  framer.push(binaryLine);
  framer.push(bomLine);
  framer.push(nuls);
  framer.close();

  expect("base64" in (frames[0] ?? {})).toBe(true);
  expect(frames[1]).toEqual({ kind: "output", descriptor: "stdout", text: "\uFEFFhi\n" });
  expect("base64" in (frames[2] ?? {})).toBe(true);

  const expected = new Uint8Array(binaryLine.byteLength + bomLine.byteLength + nuls.byteLength);
  expected.set(binaryLine, 0);
  expected.set(bomLine, binaryLine.byteLength);
  expected.set(nuls, binaryLine.byteLength + bomLine.byteLength);
  expect(reconstruct(frames)).toEqual(expected);
});
