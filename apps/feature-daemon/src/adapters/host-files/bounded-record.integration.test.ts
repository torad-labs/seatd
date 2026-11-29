import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { readBoundedJsonRecord } from "./bounded-record.ts";

const RECORD_CAP = 64;
const RECORD_TEXT = '{"pid":4242,"sessionId":"s-1"}';

const folders: string[] = [];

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

    expect(readBoundedJsonRecord(path, RECORD_CAP)).toEqual({ pid: 4242, sessionId: "s-1" });
  });

  test("a link in the record's place is refused, though its target is a sound record", () => {
    const target = recordPathInNewFolder("real.json");
    writeFileSync(target, RECORD_TEXT);
    const link = `${target}.link.json`;
    symlinkSync(target, link);

    expect(readBoundedJsonRecord(link, RECORD_CAP)).toBeUndefined();
    expect(readBoundedJsonRecord(target, RECORD_CAP)).toEqual({ pid: 4242, sessionId: "s-1" });
  });

  test("a record past the cap is refused, though it parses", () => {
    const path = recordPathInNewFolder("4242.json");
    writeFileSync(path, RECORD_TEXT);

    expect(readBoundedJsonRecord(path, RECORD_TEXT.length - 1)).toBeUndefined();
  });

  test("a FIFO in the record's place is refused at once, with no writer ever coming", () => {
    const path = recordPathInNewFolder("4242.json");
    expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);

    expect(readBoundedJsonRecord(path, RECORD_CAP)).toBeUndefined();
  });

  test("a record that opens with a byte-order mark is no record, as a plain read of it never parsed", () => {
    const path = recordPathInNewFolder("4242.json");
    writeFileSync(path, `\uFEFF${RECORD_TEXT}`);

    expect(readBoundedJsonRecord(path, RECORD_CAP)).toBeUndefined();
  });
});
