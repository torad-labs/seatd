import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createSessionNameLines } from "./session-name-lines.adapter.ts";

/*
 * The files a harness keeps its sessions' names in, read as they grow and written as the harness writes them
 * (33-session-names.md section 2), over real files.
 */

/** A first read's stretch that starts inside a long line, so the read must start at the next one. */
const LAST_STRETCH_BYTES = 20;
const LONG_LINE_BYTES = 100;
const folders: string[] = [];

afterAll(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

function freshFolder(): string {
  const folder = mkdtempSync("/tmp/seatd-session-names-");
  folders.push(folder);
  return folder;
}

describe("session name lines", () => {
  test("each read gives the whole lines the file gained since the last, and a line still being written waits", () => {
    const path = `${freshFolder()}/session_index.jsonl`;
    writeFileSync(path, '{"n":1}\n{"n":2}\n');
    const lines = createSessionNameLines();
    expect(lines.newLines(path, { firstBytes: 1024 })).toEqual(['{"n":1}', '{"n":2}']);
    appendFileSync(path, '{"n":3}\n{"n":');
    expect(lines.newLines(path, { firstBytes: 1024 })).toEqual(['{"n":3}']);
    appendFileSync(path, "4}\n");
    expect(lines.newLines(path, { firstBytes: 1024 })).toEqual(['{"n":4}']);
    expect(lines.newLines(path, { firstBytes: 1024 })).toEqual([]);
  });

  test("a partial first window becomes a full read after truncation without disturbing another file", () => {
    const folder = freshFolder();
    const long = `${folder}/long.jsonl`;
    const short = `${folder}/short.jsonl`;
    const lines = createSessionNameLines();
    const window = { firstBytes: LAST_STRETCH_BYTES };
    expect(lines.newLines(long, window)).toBeUndefined();
    writeFileSync(long, `${"x".repeat(LONG_LINE_BYTES)}\n{"last":true}\n`);
    writeFileSync(short, '{"only":true}\n');
    expect(lines.newLines(long, window)).toEqual(['{"last":true}']);
    expect(lines.newLines(short, window)).toEqual(['{"only":true}']);
    expect(lines.isReadFromStart(long)).toBe(false);
    expect(lines.isReadFromStart(short)).toBe(true);

    writeFileSync(long, '{"c":3}\n');
    expect(lines.newLines(long, window)).toEqual(['{"c":3}']);
    expect(lines.isReadFromStart(long)).toBe(true);
    expect(lines.newLines(short, window)).toEqual([]);
  });

  test("an append adds one line to a file the harness made, and never makes one", () => {
    const folder = freshFolder();
    const path = `${folder}/transcript.jsonl`;
    writeFileSync(path, '{"type":"user"}\n');
    const lines = createSessionNameLines();
    expect(lines.append(path, '{"type":"custom-title"}')).toBe(true);
    expect(readFileSync(path, "utf8")).toBe('{"type":"user"}\n{"type":"custom-title"}\n');
    expect(lines.append(`${folder}/none.jsonl`, "{}")).toBe(false);
    expect(existsSync(`${folder}/none.jsonl`)).toBe(false);
  });
});

describe("a session's names read through", () => {
  test("every line that holds the needle, the file's start included, and none of the others", () => {
    const folder = freshFolder();
    const path = `${folder}/transcript.jsonl`;
    const lines = createSessionNameLines();
    expect(lines.linesHolding(path, '"customTitle"')).toEqual([]);
    expect(lines.linesHolding(folder, '"customTitle"')).toBeUndefined();
    writeFileSync(
      path,
      `{"customTitle":"first"}\n${"x".repeat(LONG_LINE_BYTES)}\n{"customTitle":"second"}\n{"customTitle":"partial"`,
    );
    expect(lines.linesHolding(path, '"customTitle"')).toEqual([
      '{"customTitle":"first"}',
      '{"customTitle":"second"}',
    ]);
  });
});
