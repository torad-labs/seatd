import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { readBoundedJsonRecord, readPrivateTail } from "./bounded-record.ts";

const RECORD_CAP = 64;
const RECORD_TEXT = '{"pid":4242,"sessionId":"s-1"}';
/** How a missing file's error reads, when it reaches the caller. */
const MISSING_FILE = /ENOENT/u;

const folders: string[] = [];

/** A caller that takes a missing record, or a link in its place, as no record. */
const MISSING_OR_LINKED = {
  isExpectedFsError: (error: unknown): boolean =>
    error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ELOOP"),
};
/** A caller that expects no file-system error at all. */
const EXPECTS_NONE = { isExpectedFsError: (): boolean => false };

// The tests of an integration file run at once (bunfig.toml, concurrentTestGlob), so the folders go when all
// of them are done.
afterAll(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

function recordPathInNewFolder(name: string): string {
  const folder = mkdtempSync("/tmp/seatd-bounded-record-");
  folders.push(folder);
  return `${folder}/${name}`;
}

describe("a bounded JSON record read", () => {
  test("a record this user wrote reads back as its fields", () => {
    const path = recordPathInNewFolder("4242.json");
    writeFileSync(path, RECORD_TEXT);

    expect(readBoundedJsonRecord(path, RECORD_CAP, MISSING_OR_LINKED)).toEqual({
      pid: 4242,
      sessionId: "s-1",
    });
  });

  test("a link in the record's place is refused, though its target is a sound record", () => {
    const target = recordPathInNewFolder("real.json");
    writeFileSync(target, RECORD_TEXT);
    const link = `${target}.link.json`;
    symlinkSync(target, link);

    expect(readBoundedJsonRecord(link, RECORD_CAP, MISSING_OR_LINKED)).toBeUndefined();
    expect(readBoundedJsonRecord(target, RECORD_CAP, MISSING_OR_LINKED)).toEqual({
      pid: 4242,
      sessionId: "s-1",
    });
  });

  test("a record past the cap is refused, though it parses", () => {
    const path = recordPathInNewFolder("4242.json");
    writeFileSync(path, RECORD_TEXT);

    expect(readBoundedJsonRecord(path, RECORD_TEXT.length - 1, MISSING_OR_LINKED)).toBeUndefined();
  });

  test("a FIFO in the record's place is refused at once, with no writer ever coming", () => {
    const path = recordPathInNewFolder("4242.json");
    expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);

    expect(readBoundedJsonRecord(path, RECORD_CAP, MISSING_OR_LINKED)).toBeUndefined();
  });

  test("a record that opens with a byte-order mark is no record, as a plain read of it never parsed", () => {
    const path = recordPathInNewFolder("4242.json");
    writeFileSync(path, `\uFEFF${RECORD_TEXT}`);

    expect(readBoundedJsonRecord(path, RECORD_CAP, MISSING_OR_LINKED)).toBeUndefined();
  });

  test("a missing record is no record to a caller that expects it, and its error reaches one that does not", () => {
    const path = recordPathInNewFolder("missing.json");

    expect(readBoundedJsonRecord(path, RECORD_CAP, MISSING_OR_LINKED)).toBeUndefined();
    expect(() => readBoundedJsonRecord(path, RECORD_CAP, EXPECTS_NONE)).toThrow(MISSING_FILE);
  });

  test("a record that does not parse is no record, whatever file-system errors the caller expects", () => {
    const path = recordPathInNewFolder("4242.json");
    writeFileSync(path, '{"pid":');

    expect(readBoundedJsonRecord(path, RECORD_CAP, EXPECTS_NONE)).toBeUndefined();
  });
});

test("the end of an owner-only file is read however long the file is, and of nobody else's", () => {
  const path = recordPathInNewFolder("words");
  writeFileSync(path, `${"x".repeat(RECORD_CAP)}\nlast`, { mode: 0o600 });
  expect(readPrivateTail(path, RECORD_CAP)).toEndWith("x\nlast");
  expect(readPrivateTail(path, RECORD_CAP)).toHaveLength(RECORD_CAP);
  expect(readPrivateTail(path, RECORD_CAP * RECORD_CAP)).toHaveLength(RECORD_CAP + "\nlast".length);
  const open = recordPathInNewFolder("open");
  writeFileSync(open, "words", { mode: 0o644 });
  expect(() => readPrivateTail(open, RECORD_CAP)).toThrow("unsafe");
});
