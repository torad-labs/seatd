import { afterEach, describe, expect, test } from "bun:test";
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

afterEach(() => {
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

  test("a first read takes only the file's last stretch, from a line's start", () => {
    const path = `${freshFolder()}/transcript.jsonl`;
    writeFileSync(path, `${"x".repeat(LONG_LINE_BYTES)}\n{"last":true}\n`);
    expect(createSessionNameLines().newLines(path, { firstBytes: LAST_STRETCH_BYTES })).toEqual([
      '{"last":true}',
    ]);
  });

  test("a file that shrank is read again from its start, and one not there gives nothing", () => {
    const folder = freshFolder();
    const path = `${folder}/index.jsonl`;
    writeFileSync(path, '{"a":1}\n{"b":2}\n');
    const lines = createSessionNameLines();
    lines.newLines(path, { firstBytes: 1024 });
    writeFileSync(path, '{"c":3}\n');
    expect(lines.newLines(path, { firstBytes: 1024 })).toEqual(['{"c":3}']);
    expect(lines.newLines(`${folder}/missing.jsonl`, { firstBytes: 1024 })).toBeUndefined();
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
    const path = `${freshFolder()}/transcript.jsonl`;
    writeFileSync(
      path,
      `{"customTitle":"first"}\n${"x".repeat(LONG_LINE_BYTES)}\n{"customTitle":"second"}\n{"partial"`,
    );
    expect(createSessionNameLines().linesHolding(path, '"customTitle"')).toEqual([
      '{"customTitle":"first"}',
      '{"customTitle":"second"}',
    ]);
  });

  test("a session whose file is not there yet has no names, which is not a file that cannot be read", () => {
    const folder = freshFolder();
    const lines = createSessionNameLines();
    expect(lines.linesHolding(`${folder}/new-session.jsonl`, '"customTitle"')).toEqual([]);
    expect(lines.linesHolding(folder, '"customTitle"')).toBeUndefined();
  });

  test("a file whose first read took only its last stretch is not read from its start", () => {
    const folder = freshFolder();
    const long = `${folder}/long.jsonl`;
    const short = `${folder}/short.jsonl`;
    writeFileSync(long, `${"x".repeat(LONG_LINE_BYTES)}\n{"last":true}\n`);
    writeFileSync(short, '{"only":true}\n');
    const lines = createSessionNameLines();
    lines.newLines(long, { firstBytes: LAST_STRETCH_BYTES });
    lines.newLines(short, { firstBytes: LAST_STRETCH_BYTES });
    expect(lines.isReadFromStart(long)).toBe(false);
    expect(lines.isReadFromStart(short)).toBe(true);
  });
});
