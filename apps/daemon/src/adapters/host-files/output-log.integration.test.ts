import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import type { OutputLogSink, SeatOutputLogs } from "#features/seats/seat-output-log.port.ts";
import { absolute } from "#kernel/_seat-names.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import { temporaryFolders } from "./_temp-folders.ts";
import { createOutputLogs } from "./output-log.adapter.ts";

const SHARED_CAP = 5;
const REOPENED_TIMES = 20;

const newFolder = temporaryFolders("/tmp/seatd-output-log-");

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

function logPathInNewFolder(): AbsolutePath {
  return absolute(`${newFolder()}/seat.out`);
}

/** The logs of a daemon whose own folder holds none of the test's paths. */
function outputLogs(): SeatOutputLogs {
  return createOutputLogs(absolute(newFolder()));
}

function sinkAt(path: AbsolutePath): OutputLogSink {
  const opened = outputLogs().open(path, SHARED_CAP);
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
  test("two sinks share the file cap exactly and repeated closes release every descriptor", () => {
    const path = logPathInNewFolder();
    const before = openDescriptorCount();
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
    for (let round = 0; round < REOPENED_TIMES; round += 1) {
      const sink = sinkAt(path);
      expect(openDescriptorCount()).toBeGreaterThan(before);
      sink.close();
      sink.close();
    }
    expect(openDescriptorCount()).toBe(before);
    expect(readFileSync(path, "utf8")).toBe("abcde");
  });
});

describe("unsafe output log paths", () => {
  test("refuses a symlink and a FIFO without following or blocking", async () => {
    const folder = newFolder();
    const target = `${folder}/target.out`;
    writeFileSync(target, "keep");
    const link = `${folder}/link.out`;
    symlinkSync(target, link);
    expect(outputLogs().open(absolute(link), SHARED_CAP).ok).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("keep");

    const fifo = `${folder}/seat.fifo`;
    await Bun.$`mkfifo ${fifo}`.quiet();
    expect(outputLogs().open(absolute(fifo), SHARED_CAP).ok).toBe(false);
  });

  test("refuses a log in the daemon's own folder, named directly or through a linked folder, and creates nothing", () => {
    const own = newFolder();
    const outside = newFolder();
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
