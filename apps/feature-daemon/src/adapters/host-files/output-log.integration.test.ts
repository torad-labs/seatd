import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { OutputLogSink } from "#features/seats/seat-output-log.port.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { createOutputLogs } from "./output-log.adapter.ts";

const SHARED_CAP = 5;

const folders: string[] = [];

// The tests of an integration file run at once (bunfig.toml, concurrentTestGlob), so the folders go when all
// of them are done.
afterAll(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

function logPathInNewFolder(): AbsolutePath {
  const folder = mkdtempSync("/tmp/seatd-output-log-");
  folders.push(folder);
  const parsed = parseAbsolutePath(`${folder}/seat.out`);
  if (!parsed.ok) {
    throw new Error(`test path refused: ${folder}`);
  }
  return parsed.value;
}

function sinkAt(path: AbsolutePath): OutputLogSink {
  const opened = createOutputLogs().open(path, SHARED_CAP);
  if (!opened.ok) {
    throw new Error(`output log refused: ${opened.error.reason}`);
  }
  return opened.value;
}

describe("a seat output log", () => {
  test("two sinks on one path share its cap exactly, each append judged against the file", () => {
    const path = logPathInNewFolder();
    const first = sinkAt(path);
    const second = sinkAt(path);
    try {
      expect(first.append(encode("abc")).ok).toBe(true);
      expect(second.append(encode("defgh")).ok).toBe(true);
      expect(first.append(encode("x")).ok).toBe(true);
    } finally {
      first.close();
      second.close();
    }
    expect(readFileSync(path, "utf8")).toBe("abcde");
  });

  test("refuses a symlink and a FIFO without following or blocking", async () => {
    const folder = mkdtempSync("/tmp/seatd-output-log-unsafe-");
    folders.push(folder);
    const target = `${folder}/target.out`;
    writeFileSync(target, "keep");
    const link = `${folder}/link.out`;
    symlinkSync(target, link);
    const parsedLink = parseAbsolutePath(link);
    if (!parsedLink.ok) {
      throw new Error("link path rejected");
    }
    expect(createOutputLogs().open(parsedLink.value, SHARED_CAP).ok).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("keep");

    const fifo = `${folder}/seat.fifo`;
    await Bun.$`mkfifo ${fifo}`.quiet();
    const parsedFifo = parseAbsolutePath(fifo);
    if (!parsedFifo.ok) {
      throw new Error("fifo path rejected");
    }
    expect(createOutputLogs().open(parsedFifo.value, SHARED_CAP).ok).toBe(false);
  });
});
