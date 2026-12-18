import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { OutputLogSink } from "#features/seats/seat-output-log.port.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { createOutputLogs } from "./output-log.adapter.ts";

const SHARED_CAP = 5;
const REOPENED_TIMES = 20;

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

function absolute(path: string): AbsolutePath {
  const parsed = parseAbsolutePath(path);
  if (!parsed.ok) {
    throw new Error(`test path refused: ${path}`);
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

/** How many descriptors this process holds now, as the system lists them. */
function openDescriptorCount(): number {
  return readdirSync("/dev/fd").length;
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

  test("refuses a log in the daemon's own folder, named directly or through a linked folder, and creates nothing", () => {
    const own = mkdtempSync("/tmp/seatd-output-log-root-");
    const outside = mkdtempSync("/tmp/seatd-output-log-outside-");
    folders.push(own, outside);
    symlinkSync(own, `${outside}/into-root`);
    const logs = createOutputLogs(absolute(own));

    expect(logs.open(absolute(`${own}/forged.token`), SHARED_CAP).ok).toBe(false);
    expect(logs.open(absolute(`${outside}/into-root/forged.token`), SHARED_CAP).ok).toBe(false);
    expect(existsSync(`${own}/forged.token`)).toBe(false);

    const beside = logs.open(absolute(`${outside}/seat.out`), SHARED_CAP);
    expect(beside.ok).toBe(true);
    if (beside.ok) {
      beside.value.close();
    }
  });
});

describe("a seat output log, once closed", () => {
  test("a closed sink gives its file descriptor back, so a seat started again and again never runs the daemon out of them", () => {
    const path = logPathInNewFolder();
    const before = openDescriptorCount();
    for (let round = 0; round < REOPENED_TIMES; round += 1) {
      const sink = sinkAt(path);
      expect(openDescriptorCount()).toBeGreaterThan(before);
      sink.close();
      sink.close();
    }
    expect(openDescriptorCount()).toBe(before);
  });
});
