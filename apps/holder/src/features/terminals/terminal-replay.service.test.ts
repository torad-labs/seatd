import { describe, expect, test } from "bun:test";
import type { GridSize, ReplayEntry } from "./terminal.types.ts";
import { createTerminalReplay, type TerminalReplay } from "./terminal-replay.service.ts";

/* Doc 20 section 5: a terminal's replay, its checkpoint and its cap. */

const START: GridSize = { cols: 80, rows: 24 };
const WIDE: GridSize = { cols: 120, rows: 40 };
const TALL: GridSize = { cols: 100, rows: 50 };
const CAP_BYTES = 10;
const LARGE_CAP_BYTES = 1024;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function bytesOf(text: string): Uint8Array {
  return textEncoder.encode(text);
}

function replayWith(capBytes: number): TerminalReplay {
  return createTerminalReplay({ capBytes, size: START });
}

/** The entries as text and sizes, so an assertion reads as the stream it describes. */
function readable(entries: readonly ReplayEntry[]): (string | GridSize)[] {
  return entries.map((entry: ReplayEntry): string | GridSize => {
    if (entry.kind === "chunk") {
      return textDecoder.decode(entry.bytes);
    }
    return entry.size;
  });
}

describe("a terminal with no checkpoint", () => {
  test("empty reads neither advance the stream nor separate resizes at the same offset", () => {
    const replay = replayWith(LARGE_CAP_BYTES);
    replay.chunkRead(new Uint8Array());
    expect(replay.snapshot().entries).toEqual([]);
    expect(replay.offset()).toBe(0);

    replay.chunkRead(bytesOf("one"));
    replay.resized(WIDE);
    replay.chunkRead(new Uint8Array());
    replay.resized(TALL);
    replay.chunkRead(bytesOf("two"));

    const snapshot = replay.snapshot();
    expect(snapshot.size).toEqual(START);
    expect(snapshot.screen).toBeUndefined();
    expect(snapshot.isTruncated).toBe(false);
    expect(readable(snapshot.entries)).toEqual(["one", TALL, "two"]);
    expect(replay.offset()).toBe("onetwo".length);
  });
});

describe("the cap", () => {
  test("a sliding byte cap promotes a resize only once every byte before it is gone", () => {
    const replay = replayWith(CAP_BYTES);
    replay.chunkRead(bytesOf("abcdef"));
    replay.resized(WIDE);
    replay.chunkRead(bytesOf("ghijkl"));

    const partial = replay.snapshot();
    expect(partial.isTruncated).toBe(true);
    expect(partial.size).toEqual(START);
    expect(readable(partial.entries)).toEqual(["cdef", WIDE, "ghijkl"]);
    expect(replay.offset()).toBe("abcdefghijkl".length);

    replay.chunkRead(bytesOf("mnop"));
    const trimmed = replay.snapshot();
    expect(trimmed.size).toEqual(WIDE);
    expect(readable(trimmed.entries)).toEqual(["ghijkl", "mnop"]);
    expect(replay.offset()).toBe("abcdef".length + CAP_BYTES);
  });

  test("a truncated replay loses its checkpoint and only recovers from a retained offset", () => {
    const replay = replayWith(CAP_BYTES);
    replay.chunkRead(bytesOf("abc"));
    expect(replay.checkpoint({ offset: 3, size: WIDE, screen: bytesOf("screen") }).ok).toBe(true);
    replay.chunkRead(bytesOf("defghijklmn"));

    const snapshot = replay.snapshot();
    expect(snapshot.screen).toBeUndefined();
    expect(snapshot.isTruncated).toBe(true);
    expect(snapshot.size).toEqual(WIDE);
    expect(readable(snapshot.entries)).toEqual(["efghijklmn"]);
    const tooOld = replay.checkpoint({ offset: 3, size: WIDE, screen: bytesOf("lost") });
    expect(tooOld).toMatchObject({ ok: false, error: { reason: expect.stringContaining("precedes") } });
    expect(replay.snapshot()).toEqual(snapshot);
    expect(replay.checkpoint({ offset: 14, size: START, screen: bytesOf("drawn") }).ok).toBe(true);
    expect(replay.snapshot()).toMatchObject({
      isTruncated: false,
      entries: [],
      size: START,
      screen: bytesOf("drawn"),
    });
  });
});

describe("a checkpoint", () => {
  test("stands for every chunk and resize up to its offset, and the replay goes on from it", () => {
    const replay = replayWith(LARGE_CAP_BYTES);
    replay.chunkRead(bytesOf("one"));
    replay.resized(WIDE);
    replay.chunkRead(bytesOf("two"));
    expect(replay.checkpoint({ offset: 6, size: WIDE, screen: bytesOf("drawn") }).ok).toBe(true);
    replay.resized(TALL);
    replay.chunkRead(bytesOf("three"));

    const snapshot = replay.snapshot();
    expect(textDecoder.decode(snapshot.screen)).toBe("drawn");
    expect(snapshot.size).toEqual(WIDE);
    expect(readable(snapshot.entries)).toEqual([TALL, "three"]);
  });

  test("a checkpoint is refused before its offset arrives and cannot be replaced by an older one", () => {
    const replay = replayWith(LARGE_CAP_BYTES);
    replay.chunkRead(bytesOf("abc"));
    const checkpoint = { offset: 4, size: START, screen: bytesOf("drawn") };
    expect(replay.checkpoint(checkpoint)).toMatchObject({
      ok: false,
      error: { reason: expect.stringContaining("past") },
    });
    expect(replay.snapshot().screen).toBeUndefined();
    replay.chunkRead(bytesOf("def"));
    expect(replay.checkpoint(checkpoint).ok).toBe(true);
    const stale = replay.checkpoint({ offset: 3, size: WIDE, screen: bytesOf("earlier") });
    expect(stale).toMatchObject({ ok: false, error: { reason: expect.stringContaining("older") } });
    const held = replay.snapshot();
    expect(textDecoder.decode(held.screen)).toBe("drawn");
    expect(held.size).toEqual(START);
    expect(readable(held.entries)).toEqual(["ef"]);
  });
});
