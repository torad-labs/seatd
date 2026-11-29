// Integration test: the real native library against fixtures/screen-corpus. Build it first with build-native.
// The recordings are raw PTY chunks. frames/<name>.json holds the viewport @xterm/headless showed after each
// chunk, frozen once. The engine trims every row's trailing spaces as tmux's capture-pane does, while xterm
// keeps spaces a program wrote, so both sides are compared with each row's trailing whitespace trimmed.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { fnv1a, TEST_TIMEOUT_MS } from "./_screen-test-support.ts";
import { decodeRecording } from "./recording.ts";
import { RioScreen } from "./rio-screen.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const CORPUS_DIR = Bun.fileURLToPath(new URL("../../../fixtures/screen-corpus/", import.meta.url));
const FRAMES_DIR = `${CORPUS_DIR}frames`;
const MIN_RECORDINGS = 6;

interface FrozenFrames {
  readonly cols: number;
  readonly rows: number;
  readonly scrollback: number;
  readonly frames: readonly string[];
}

interface Replay {
  readonly chunks: Uint8Array[];
  readonly frozen: FrozenFrames;
}

/** Orders names by UTF-16 code unit, as a bare `sort()` does. */
const byCodeUnit = (first: string, second: string): number => Number(first > second) - Number(first < second);

const listRecordings = (): string[] => {
  const names: string[] = [];
  for (const file of new Bun.Glob("*.json").scanSync({ cwd: FRAMES_DIR })) {
    names.push(file.slice(0, -".json".length));
  }
  return names.sort(byCodeUnit);
};

const loadReplay = async (name: string): Promise<Replay> => {
  const chunks = decodeRecording(await Bun.file(`${CORPUS_DIR}${name}.json`).text());
  const frozen: FrozenFrames = await Bun.file(`${FRAMES_DIR}/${name}.json`).json();
  return { chunks, frozen };
};

const openScreen = (frozen: FrozenFrames): RioScreen => {
  const { cols, rows, scrollback } = frozen;
  return new RioScreen({ cols, rows, scrollback });
};

const trimRows = (frame: string): string => {
  const rows = frame.split("\n");
  return rows.map((row) => row.trimEnd()).join("\n");
};

const firstDifference = (got: string, expected: string): string => {
  const gotRows = got.split("\n");
  const expectedRows = expected.split("\n");
  const count = Math.max(gotRows.length, expectedRows.length);
  for (let row = 0; row < count; row += 1) {
    if (gotRows[row] !== expectedRows[row]) {
      return `row ${row}: got ${JSON.stringify(gotRows[row])}, expected ${JSON.stringify(expectedRows[row])}`;
    }
  }
  return "no differing row";
};

/** What is wrong with the hash after the first chunk that breaks it, or nothing when it holds throughout. */
const hashFaultsOf = (name: string, { chunks, frozen }: Replay): string[] => {
  using screen = openScreen(frozen);
  let previous = screen.hash();
  for (const [index, chunk] of chunks.entries()) {
    const isDamaged = screen.feed(chunk);
    const hash = screen.hash();
    if (hash !== fnv1a(screen.frame())) {
      return [`${name}, after chunk ${index}, the hash is not the FNV-1a of the frame`];
    }
    if (!isDamaged && hash !== previous) {
      return [`${name}, after chunk ${index}, the hash changed without damage`];
    }
    previous = hash;
  }
  return [];
};

const recordings = listRecordings();

describe("the screen engine on the recorded sessions", () => {
  test("the corpus holds every recorded session", () => {
    expect(recordings.length).toBeGreaterThanOrEqual(MIN_RECORDINGS);
  });

  for (const name of recordings) {
    test(`${name}: each frame equals the one @xterm/headless showed`, async () => {
      const { chunks, frozen } = await loadReplay(name);
      expect(frozen.frames.length).toBe(chunks.length);
      using screen = openScreen(frozen);
      for (const [index, chunk] of chunks.entries()) {
        screen.feed(chunk);
        const got = trimRows(screen.frame());
        const expected = frozen.frames[index] ?? "";
        if (got !== expected) {
          throw new Error(`${name}, after chunk ${index}, ${firstDifference(got, expected)}`);
        }
      }
    });

    test(`${name}: the hash is the legacy FNV-1a and holds when a feed reports no damage`, async () => {
      expect(hashFaultsOf(name, await loadReplay(name))).toEqual([]);
    });
  }
});
