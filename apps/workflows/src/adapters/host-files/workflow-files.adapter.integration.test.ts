import { expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { nextSegment } from "@seatd/protocol/pipe-journal-segments";
import { encodePipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import {
  type Captured,
  isMounted,
  mountOf,
  readFrames,
  replayDirectory,
  WINDOW,
} from "./workflow-files.adapter.ts";

const LAST = 3;
function output(seq: number, text: string): PipeStreamV2Frame {
  return { v: 2, source: "s", child: 1, seq, at: 0, kind: "output", descriptor: "stdout", text };
}

function lineOf(frame: PipeStreamV2Frame): Uint8Array {
  const encoded = encodePipeStreamV2Frame(frame);
  if (!encoded.ok) {
    throw new Error(encoded.error.reason);
  }
  return encoded.value;
}

function seqs(captured: readonly Captured[]): number[] {
  return captured.map(({ frame }) => frame.seq);
}

test("a cursor goes on through every file of a journal, and past a line longer than one read", async () => {
  using folder = replayDirectory();
  const first = lineOf(output(1, "one"));
  const long = lineOf(output(2, "x".repeat(WINDOW * 2)));
  const last = lineOf(output(LAST, "three"));
  const second = nextSegment(LAST, first.length + long.length);
  await Bun.write(`${folder.path}/journal.ndjson`, Bun.concatArrayBuffers([first, long]));
  await Bun.write(`${folder.path}/${second.name}`, last);

  const start = await readFrames(folder.path, 0);
  expect(seqs(start)).toEqual([1]);
  const middle = await readFrames(folder.path, start.at(-1)?.offset ?? 0);
  expect(seqs(middle)).toEqual([2]);
  const cursor = middle.at(-1)?.offset ?? 0;
  expect(cursor).toBe(second.base);
  const end = await readFrames(folder.path, cursor);
  expect(seqs(end)).toEqual([LAST]);
  expect(await readFrames(folder.path, end.at(-1)?.offset ?? 0)).toEqual([]);

  // The oldest file is the first to go. A cursor in it has lost its place, and one after it has not.
  unlinkSync(`${folder.path}/journal.ndjson`);
  expect(seqs(await readFrames(folder.path, cursor))).toEqual([LAST]);
  await expect(readFrames(folder.path, 0)).rejects.toThrow("no longer has what follows");
});

test("a folder is on the volume mounted nearest above it, and a plain folder is no mount point", async () => {
  using folder = replayDirectory();
  const mount = mountOf(folder.path) ?? "";
  expect(folder.path.startsWith(mount)).toBe(true);
  expect(isMounted(mount)).toBe(true);
  expect(isMounted(folder.path)).toBe(false);
  expect(mountOf("/dev")).toBe("/dev");
  expect(mountOf("/")).toBe("/");
  expect(mountOf(`${folder.path}/none`)).toBeUndefined();
  expect(isMounted(`${folder.path}/none`)).toBe(false);
  // The host answers with another error than "there is none" here, as it does for a network volume that dropped.
  await Bun.write(`${folder.path}/file`, "");
  expect(isMounted(`${folder.path}/file/volume`)).toBe(false);
});
