import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { replacePrivateFile } from "@seatd/host/files/private-file";
import { journalSegmentsOf, segmentAt } from "@seatd/protocol/pipe-journal-segments";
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

function artifactPath(root: string, artifact: Artifact): string {
  if (Bun.CryptoHasher.hash("sha256", artifact.code, "hex") !== artifact.sha256) {
    throw new Error("artifact digest mismatch");
  }
  return `${root}/workflow-${artifact.sha256}.mjs`;
}

/** Into a directory of the caller's own, which has no earlier copy to trust or replace. */
function materializeOnce(root: string, artifact: Artifact): string {
  const path = artifactPath(root, artifact);
  publish(path, artifact.code);
  return path;
}

async function materialize(root: string, artifact: Artifact): Promise<string> {
  const path = artifactPath(root, artifact);
  if (!(await Bun.file(path).exists()) || (await Bun.file(path).text()) !== artifact.code) {
    publish(path, artifact.code);
  }
  return path;
}

interface Captured {
  frame: PipeStreamV2Frame;
  offset: number;
}

/** The file of a journal that a cursor reads from, and where in it. A long journal goes on in new files. */
function journalPlace(directory: string, offset: number): { readonly path: string; readonly start: number } {
  const segment = segmentAt(journalSegmentsOf(readdirSync(directory)), offset);
  if (segment === undefined) {
    throw new Error("the journal no longer has what follows the committed cursor");
  }
  return { path: `${directory}/${segment.name}`, start: offset - segment.base };
}

/** Whether what was read is the start of one long line, which takes a wider window to read whole. */
function isPartOfLine(bytes: Uint8Array): boolean {
  return bytes.length === WINDOW && !bytes.includes(LF);
}

async function readFrames(directory: string, offset: number): Promise<Captured[]> {
  const { path, start } = journalPlace(directory, offset);
  const file = Bun.file(path);
  if (file.size < start) {
    throw new Error("journal truncated before committed cursor");
  }
  let bytes = await file.slice(start, start + WINDOW).bytes();
  if (isPartOfLine(bytes)) {
    bytes = await file.slice(start, start + MAX_PIPE_V2_LINE_BYTES).bytes();
  }
  return framesOf(bytes, offset);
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

/** Whether it was the host that could not look at a path or change it. */
function isHostError(error: unknown): error is Error & { readonly code: unknown } {
  return error instanceof Error && "code" in error;
}

/** Whether a folder could not be looked at or removed because there is none. */
function isMissing(error: unknown): boolean {
  if (isHostError(error)) {
    return error.code === "ENOENT";
  }
  throw error;
}

/** Whether a volume is mounted at a path. A folder where one could be, or was, is on the volume of the folder above. */
function isMountPoint(path: string): boolean {
  const dev = lstatSync(path, { throwIfNoEntry: false })?.dev;
  return dev !== undefined && (path === "/" || dev !== lstatSync(`${path}/..`).dev);
}

/** Where the volume that a folder is on is mounted, if there is such a folder. */
function mountOf(folder: string): string | undefined {
  if (statSync(folder, { throwIfNoEntry: false }) === undefined) {
    return undefined;
  }
  let path = realpathSync(folder);
  while (!isMountPoint(path)) {
    path = realpathSync(`${path}/..`);
  }
  return path;
}

/** Whether a volume is known to be mounted at a path. One that cannot be looked at, as a dropped network one, is not. */
function isMounted(path: string): boolean {
  try {
    return isMountPoint(path);
  } catch (error) {
    if (isHostError(error)) {
      return false;
    }
    throw error;
  }
}

/** Whether a folder has nothing in it, or there is none. */
function isFolderEmpty(path: string): boolean {
  try {
    return readdirSync(path).length === 0;
  } catch (error) {
    return isMissing(error);
  }
}

/** Removes a folder that has nothing in it, and says whether there is none any more. Any other is left as it is. */
function isFolderGone(path: string): boolean {
  try {
    rmdirSync(path);
    return true;
  } catch (error) {
    return isMissing(error);
  }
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
  isFolderEmpty,
  isFolderGone,
  isMounted,
  isPartOfLine,
  journalPlace,
  materialize,
  materializeOnce,
  mountOf,
  publish,
  readFrames,
  removeSocket,
  replayDirectory,
  sealSocket,
  verifyRoot,
  WINDOW,
};
