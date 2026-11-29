// Feeds each frozen tmux fixture through the real screen engine and compares it with tmux's own capture.
// <name>.ansi.txt is `tmux capture-pane -p -e` and <name>.plain.txt is `tmux capture-pane -p` of the same
// pane (fixtures/tmux-parity/README.md). A fixture passes when the engine's frame equals the plain capture.
// A capture is not a live byte stream, so it is replayed the way the legacy Pf5ParityTest replays it:
//   - a bare LF is a row separator and becomes CRLF, so the cursor returns to column 0;
//   - the grid is 200 columns, wide enough that no line wraps, with one row per line of the plain capture;
//   - the capture's final LF ends the last row and does not start another, so it is dropped. Fed as CRLF it
//     would scroll the grid up one row. The legacy fed it and read rows from the top of the buffer, which
//     hid the scroll.
// Exits non-zero on any difference, and on a corpus of fewer than five fixtures: an empty one never passes.
import { RioScreen } from "../packages/screen-engine/src/rio-screen.ts";

const FIXTURE_DIR = Bun.fileURLToPath(new URL("../fixtures/tmux-parity/", import.meta.url));
const MIN_FIXTURES = 5;
const GRID_COLS = 200;
const ANSI_SUFFIX = ".ansi.txt";
const TRAILING_LF = /\n$/u;

interface Verdict {
  readonly line: string;
  readonly isPass: boolean;
}

/** Orders names by UTF-16 code unit, as a bare `sort()` does. */
const byCodeUnit = (first: string, second: string): number => Number(first > second) - Number(first < second);

const listFixtures = async (): Promise<string[]> => {
  const names: string[] = [];
  for await (const file of new Bun.Glob(`*${ANSI_SUFFIX}`).scan({ cwd: FIXTURE_DIR })) {
    names.push(file.slice(0, -ANSI_SUFFIX.length));
  }
  return names.sort(byCodeUnit);
};

const toLiveStream = (ansi: string): string => {
  const lf = ansi.replaceAll("\r\n", "\n");
  const rows = lf.replace(TRAILING_LF, "");
  return rows.replaceAll("\n", "\r\n");
};

const render = (ansi: string, rows: number): string => {
  using screen = new RioScreen({ cols: GRID_COLS, rows });
  screen.feed(new TextEncoder().encode(toLiveStream(ansi)));
  return screen.frame();
};

const firstDifference = (got: string, expected: string): string => {
  const gotLines = got.split("\n");
  const expectedLines = expected.split("\n");
  const count = Math.max(gotLines.length, expectedLines.length);
  for (let line = 0; line < count; line += 1) {
    const gotLine = JSON.stringify(gotLines[line]);
    const expectedLine = JSON.stringify(expectedLines[line]);
    if (gotLine !== expectedLine) {
      return `line ${line}\n  got:      ${gotLine}\n  expected: ${expectedLine}`;
    }
  }
  return "no differing line";
};

const verdictOf = async (name: string): Promise<Verdict> => {
  const ansi = await Bun.file(`${FIXTURE_DIR}${name}${ANSI_SUFFIX}`).text();
  const plain = await Bun.file(`${FIXTURE_DIR}${name}.plain.txt`).text();
  const rows = plain.split("\n").length - 1;
  const frame = render(ansi, rows);
  if (frame === plain) {
    return { line: `PASS ${name}`, isPass: true };
  }
  return { line: `FAIL ${name} ${firstDifference(frame, plain)}`, isPass: false };
};

const main = async (): Promise<0 | 1> => {
  const names = await listFixtures();
  if (names.length < MIN_FIXTURES) {
    console.log(`FAIL the corpus at ${FIXTURE_DIR} has ${names.length} fixtures, needs ${MIN_FIXTURES}`);
    return 1;
  }
  const verdicts = await Promise.all(names.map(verdictOf));
  for (const verdict of verdicts) {
    console.log(verdict.line);
  }
  const failures = verdicts.filter((verdict) => !verdict.isPass).length;
  if (failures === 0) {
    console.log(`\nparity passed: ${names.length} fixtures`);
    return 0;
  }
  console.log(`\nparity failed: ${failures} of ${names.length}`);
  return 1;
};

process.exitCode = await main();
