// Integration test: it loads the real libseatd_screen.so through bun:ffi. Build it first with
// `bun scripts/build-native.ts`. The port's shared behavior is the contract suite, which the
// memory double's test runs too; what follows it is what only the native engine does.
import { describe, expect, test } from "bun:test";
import { describeScreenEngineContract } from "#features/screen/screen-engine-factory.contract.ts";
import type { ScreenEngine, ScreenEngineFactory } from "#features/screen/screen-engine-factory.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import { createRioScreenEngineFactory } from "./rio-screen.adapter.ts";

const CANONICAL: GridSize = { cols: 20, rows: 4 };
const FNV_OFFSET_BASIS = 0x81_1c_9d_c5;
const FNV_PRIME = 0x01_00_01_93;
const DEADLINE_WAIT_BOUND_MS = 2000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const RED_FOREGROUND = "\u001b[31m";
const RESET_STYLE = "\u001b[0m";

const createEngines = (): ScreenEngineFactory =>
  createRioScreenEngineFactory({ libraryPath: undefined, scrollback: undefined });

// Waits on the engine's own answer, sleeping only the milliseconds it says are left.
async function reachSyncDeadline(engine: ScreenEngine): Promise<void> {
  const givenUpAt = performance.now() + DEADLINE_WAIT_BOUND_MS;
  let left = engine.syncDeadlineMs();
  while (left !== undefined && left > 0) {
    if (performance.now() > givenUpAt) {
      throw new Error(`the sync deadline never came, ${left} ms left`);
    }
    await Bun.sleep(left);
    left = engine.syncDeadlineMs();
  }
}

describeScreenEngineContract("rio-screen", { create: createEngines, reachSyncDeadline });

/** FNV-1a over the frame's UTF-16 code units, the hash the library computes natively. */
function contentHash(text: string): number {
  let hash = FNV_OFFSET_BASIS;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), FNV_PRIME);
  }
  return hash >>> 0;
}

function feed(engine: ScreenEngine, text: string): boolean {
  return engine.feed(encoder.encode(text)).isDamaged;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((chunk) => typeof chunk === "string");
}

/** The recorded Claude Code session, as the chunks of output it was captured in. */
async function recordedChunks(): Promise<Uint8Array[]> {
  const recording = new URL("../../../../../fixtures/screen-corpus/claude-typing.json", import.meta.url);
  const recorded: unknown = await Bun.file(recording).json();
  if (!isStringArray(recorded)) {
    throw new Error("the screen corpus recording is not an array of base64 chunks");
  }
  return recorded.map((chunk) => Uint8Array.fromBase64(chunk));
}

describe("the rio-screen adapter, what it reports", () => {
  test("the hash is FNV-1a over the frame the engine reports", () => {
    using engine = createEngines().create(CANONICAL);
    feed(engine, "hello\r\nworld");
    expect(engine.hash()).toBe(contentHash(engine.frame()));
  });

  test("a device-attributes query is answered without damaging the screen", () => {
    using engine = createEngines().create(CANONICAL);
    feed(engine, "hello");
    expect(feed(engine, "\u001b[c")).toBe(false);
    expect(engine.takeReplies().length).toBeGreaterThan(0);
  });

  test("a redraw of the same text reports damage, which the hash then shows is no change", () => {
    using engine = createEngines().create(CANONICAL);
    feed(engine, "hello");
    const first = engine.hash();
    expect(feed(engine, "\u001b[1;1Hhello")).toBe(true);
    expect(engine.hash()).toBe(first);
  });

  test("a color query is answered from the default theme", () => {
    using engine = createEngines().create(CANONICAL);
    feed(engine, "\u001b]11;?\u0007");
    expect(decoder.decode(engine.takeReplies())).toBe("\u001b]11;rgb:0000/0000/0000\u0007");
  });
});

describe("the rio-screen adapter, its cells", () => {
  test("cells rename the snapshot's text and keep widths and styles", () => {
    using engine = createEngines().create(CANONICAL);
    feed(engine, `A${RED_FOREGROUND}B${RESET_STYLE}`);
    const [first] = engine.cells();
    expect(first?.[0]).toMatchObject({ chars: "A", width: 1 });
    expect(first?.[0]?.style.isDefault).toBe(true);
    expect(first?.[1]).toMatchObject({ chars: "B", width: 1 });
    expect(first?.[1]?.style).toMatchObject({ fgKind: 1, fg: 1, isDefault: false });
  });

  // The closed submit loop tells Claude Code's placeholder from text typed in its shape only by
  // the placeholder being drawn dim (features/submit/input-line.policy.ts), so the engine must
  // report the recorded placeholder's cells as dim and the prompt before it as not dim.
  test("the recorded Claude Code placeholder comes back dim, after a prompt that is not", async () => {
    const chunks = await recordedChunks();
    const placeholder = 'Try "edit <filepath> to..."';
    using engine = createEngines().create({ cols: 80, rows: 24 });
    let row = -1;
    for (const chunk of chunks) {
      engine.feed(chunk);
      row = engine
        .frame()
        .split("\n")
        .findIndex((line) => line.startsWith(`❯ ${placeholder}`));
      if (row >= 0) {
        break;
      }
    }
    expect(row).toBeGreaterThanOrEqual(0);
    const cells = engine.cells()[row] ?? [];
    expect(cells[0]).toMatchObject({ chars: "❯" });
    expect(cells[0]?.style.isDim).toBe(false);
    const glyphs = cells.slice(1).filter((cell) => cell.chars.trim().length > 0);
    expect(glyphs.map((cell) => cell.chars).join("")).toBe(placeholder.replaceAll(" ", ""));
    expect(glyphs.every((cell) => cell.style.isDim)).toBe(true);
  });
});
