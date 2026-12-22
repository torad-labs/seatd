import { chmodSync, lstatSync, mkdtempSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { replacePrivateFile } from "@seatd/host/files/private-file";
import { MAX_PIPE_V2_LINE_BYTES, parsePipeStreamV2Line } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import type { Artifact } from "@seatd/workflow/plan";

const PRIVATE_FILE = 0o600;
const PRIVATE_BITS = 0o100;
const WINDOW = 262_144;
const LF = 10;
function verifyRoot(root: string): string {
  const path = realpathSync(root);
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode % PRIVATE_BITS !== 0) {
    throw new Error("workflow root must be a private directory owned by this user");
  }
  for (const suffix of ["", "-wal", "-shm"]) {
    const file = lstatSync(`${path}/workflows.sqlite${suffix}`, { throwIfNoEntry: false });
    if (file !== undefined && (!file.isFile() || file.uid !== stat.uid || file.nlink !== 1)) {
      throw new Error("unsafe workflow database path");
    }
  }
  return path;
}

function removeSocket(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) {
    return;
  }
  if (!stat.isSocket() || stat.uid !== process.getuid?.()) {
    throw new Error("not our workflow socket");
  }
  unlinkSync(path);
}

function sealSocket(path: string): void {
  chmodSync(path, PRIVATE_FILE);
}

function publish(path: string, text: string): void {
  const written = replacePrivateFile(path, new TextEncoder().encode(text), {
    mode: PRIVATE_FILE,
    unique: crypto.randomUUID(),
    isHidden: true,
  });
  if (!written.ok) {
    throw new Error(`cannot write workflow file: ${path}`);
  }
}

async function materialize(root: string, artifact: Artifact): Promise<string> {
  if (Bun.CryptoHasher.hash("sha256", artifact.code, "hex") !== artifact.sha256) {
    throw new Error("artifact digest mismatch");
  }
  const path = `${root}/workflow-${artifact.sha256}.mjs`;
  if (!(await Bun.file(path).exists()) || (await Bun.file(path).text()) !== artifact.code) {
    publish(path, artifact.code);
  }
  return path;
}

interface Captured {
  frame: PipeStreamV2Frame;
  offset: number;
}

async function readFrames(directory: string, offset: number): Promise<Captured[]> {
  const file = Bun.file(`${directory}/journal.ndjson`);
  if (file.size < offset) {
    throw new Error("journal truncated before committed cursor");
  }
  return framesOf(await file.slice(offset, offset + WINDOW).bytes(), offset);
}

function framesOf(bytes: Uint8Array, offset: number): Captured[] {
  const frames: Captured[] = [];
  let from = 0;
  for (let end = bytes.indexOf(LF); end >= 0; end = bytes.indexOf(LF, from)) {
    const read = parsePipeStreamV2Line(bytes.subarray(from, end));
    if (!read.ok) {
      throw new Error(read.error.reason);
    }
    from = end + 1;
    frames.push({ frame: read.value, offset: offset + from });
  }
  if (bytes.length - from >= MAX_PIPE_V2_LINE_BYTES) {
    throw new Error("invalid or oversized journal tail");
  }
  return frames;
}

function replayDirectory(): Disposable & { path: string } {
  const path = mkdtempSync(`${realpathSync("/tmp")}/seatd-replay-`);
  return {
    path,
    [Symbol.dispose](): void {
      rmSync(path, { recursive: true, force: true });
    },
  };
}

export type { Captured };
export {
  framesOf,
  materialize,
  publish,
  readFrames,
  removeSocket,
  replayDirectory,
  sealSocket,
  verifyRoot,
  WINDOW,
};
