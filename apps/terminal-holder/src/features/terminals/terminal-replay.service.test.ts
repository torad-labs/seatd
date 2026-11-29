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
  test("replays from its first byte: every chunk and resize in the order they came, at its starting size", () => {
    const replay = replayWith(LARGE_CAP_BYTES);
    replay.chunkRead(bytesOf("one"));
    replay.resized(WIDE);
    replay.chunkRead(bytesOf("two"));

    const snapshot = replay.snapshot();
    expect(snapshot.size).toEqual(START);
    expect(snapshot.screen).toBeUndefined();
    expect(snapshot.isTruncated).toBe(false);
    expect(readable(snapshot.entries)).toEqual(["one", WIDE, "two"]);
    expect(replay.offset()).toBe("onetwo".length);
  });

  test("an empty read adds nothing", () => {
    const replay = replayWith(LARGE_CAP_BYTES);
    replay.chunkRead(new Uint8Array());
    expect(replay.snapshot().entries).toEqual([]);
    expect(replay.offset()).toBe(0);
  });

  test("two resizes with no output between them keep only the later size", () => {
    const replay = replayWith(LARGE_CAP_BYTES);
    replay.chunkRead(bytesOf("one"));
    replay.resized(WIDE);
    replay.resized(TALL);
    expect(readable(replay.snapshot().entries)).toEqual(["one", TALL]);
  });
});

describe("the cap", () => {
  test("past the cap the oldest bytes go, the replay is marked truncated, and the offset still counts every byte", () => {
    const replay = replayWith(CAP_BYTES);
    replay.chunkRead(bytesOf("abcdef"));
    replay.chunkRead(bytesOf("ghijkl"));

    const snapshot = replay.snapshot();
    expect(snapshot.isTruncated).toBe(true);
    expect(readable(snapshot.entries)).toEqual(["cdef", "ghijkl"]);
    expect(replay.offset()).toBe("abcdefghijkl".length);
  });

  test("a resize before every byte kept becomes the size the replay opens at", () => {
    const replay = replayWith(CAP_BYTES);
    replay.chunkRead(bytesOf("abcdef"));
    replay.resized(WIDE);
    replay.chunkRead(bytesOf("ghijklmnop"));

    const snapshot = replay.snapshot();
    expect(snapshot.size).toEqual(WIDE);
    expect(readable(snapshot.entries)).toEqual(["ghijklmnop"]);
  });

  test("the bytes that pass the cap take the checkpoint with them", () => {
    const replay = replayWith(CAP_BYTES);
    replay.chunkRead(bytesOf("abc"));
    expect(replay.checkpoint({ offset: 3, size: WIDE, screen: bytesOf("screen") }).ok).toBe(true);
    replay.chunkRead(bytesOf("defghijklmn"));

    const snapshot = replay.snapshot();
    expect(snapshot.screen).toBeUndefined();
    expect(snapshot.isTruncated).toBe(true);
    expect(snapshot.size).toEqual(WIDE);
    expect(readable(snapshot.entries)).toEqual(["efghijklmn"]);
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

  test("makes a truncated replay whole again", () => {
    const replay = replayWith(CAP_BYTES);
    replay.chunkRead(bytesOf("abcdefghijklmn"));
    expect(replay.snapshot().isTruncated).toBe(true);
    expect(replay.checkpoint({ offset: 14, size: START, screen: bytesOf("drawn") }).ok).toBe(true);
    expect(replay.snapshot().isTruncated).toBe(false);
    expect(replay.snapshot().entries).toEqual([]);
  });

  test("inside a chunk keeps the part of the chunk past its offset", () => {
    const replay = replayWith(LARGE_CAP_BYTES);
    replay.chunkRead(bytesOf("abcdef"));
    expect(replay.checkpoint({ offset: 4, size: START, screen: bytesOf("drawn") }).ok).toBe(true);
    expect(readable(replay.snapshot().entries)).toEqual(["ef"]);
  });

  test("is refused when its offset lies past what the terminal has read", () => {
    const replay = replayWith(LARGE_CAP_BYTES);
    replay.chunkRead(bytesOf("abc"));
    const checkpointed = replay.checkpoint({ offset: 4, size: START, screen: bytesOf("drawn") });
    expect(checkpointed).toMatchObject({ ok: false, error: { reason: expect.stringContaining("past") } });
    expect(replay.snapshot().screen).toBeUndefined();
  });

  test("is refused when it is older than the one held", () => {
    const replay = replayWith(LARGE_CAP_BYTES);
    replay.chunkRead(bytesOf("abcdef"));
    expect(replay.checkpoint({ offset: 6, size: START, screen: bytesOf("later") }).ok).toBe(true);
    const checkpointed = replay.checkpoint({ offset: 3, size: START, screen: bytesOf("earlier") });
    expect(checkpointed).toMatchObject({ ok: false, error: { reason: expect.stringContaining("older") } });
    expect(textDecoder.decode(replay.snapshot().screen)).toBe("later");
  });

  test("is refused when it comes before the oldest byte the replay keeps", () => {
    const replay = replayWith(CAP_BYTES);
    replay.chunkRead(bytesOf("abcdefghijklmn"));
    const checkpointed = replay.checkpoint({ offset: 2, size: START, screen: bytesOf("drawn") });
    expect(checkpointed).toMatchObject({ ok: false, error: { reason: expect.stringContaining("precedes") } });
    expect(replay.snapshot().isTruncated).toBe(true);
  });
});
