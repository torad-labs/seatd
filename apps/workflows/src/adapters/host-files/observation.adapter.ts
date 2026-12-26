import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { MAX_PIPE_V2_LINE_BYTES } from "@seatd/protocol/pipe-stream-v2";
import type { ObserveNode } from "@seatd/workflow/plan";
import { type Captured, framesOf, isPartOfLine, journalPlace, WINDOW } from "./workflow-files.adapter.ts";

const GROUP_AND_OTHER = 0o100;
const STICKY = 0o1000;
const WRITABLE = /[2367]/u;
const OCTAL = 8;
const decoder = new TextDecoder("utf-8", { fatal: true });

// Walk the canonical path admitted by the verifier. Shared sticky /tmp is
// allowed, but not symlinks, foreign ancestors or shared journal folders.
function checkDirectory(directory: string): void {
  let path = "";
  const uid = process.getuid?.();
  for (const part of directory.slice(1).split("/")) {
    path += `/${part}`;
    const stat = lstatSync(path);
    const bits = stat.mode % GROUP_AND_OTHER;
    const sticky = Math.floor(stat.mode / STICKY) % 2 === 1;
    if (
      !stat.isDirectory() ||
      (stat.uid !== 0 && stat.uid !== uid) ||
      (!sticky && WRITABLE.test(bits.toString(OCTAL))) ||
      (path === directory && (stat.uid !== uid || bits !== 0))
    ) {
      throw new Error("unsafe observation directory");
    }
  }
}

function observePath(path: string, resources: DisposableStack): number {
  const fd = openSync(path, constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK);
  resources.defer(() => closeSync(fd));
  return fd;
}

function read(path: string, start?: number, window: number = WINDOW): Uint8Array {
  const fd = openSync(path, constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      stat.nlink !== 1 ||
      stat.mode % GROUP_AND_OTHER !== 0 ||
      (start === undefined && stat.size > WINDOW)
    ) {
      throw new Error("unsafe observation file");
    }
    const from = start ?? 0;
    if (stat.size < from) {
      throw new Error("observation truncated before committed cursor");
    }
    const bytes = new Uint8Array(Math.min(stat.size - from, window));
    const length = readSync(fd, bytes, 0, bytes.length, from);
    if (length !== bytes.length) {
      throw new Error("short observation read");
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function record(text: string): JsonObject {
  const value: JsonValue = JSON.parse(text);
  if (!isJsonObjectValue(value)) {
    throw new Error("invalid observation record");
  }
  return value;
}

// The initial registration is immutable across child switches. No lease,
// action socket, capability file or writer-side journal recovery is needed.
function registration(node: ObserveNode): string {
  const { directory, source } = node;
  checkDirectory(directory);
  const receipt = decoder.decode(read(`${directory}/launch-1`));
  const split = receipt.indexOf("\n");
  const body = receipt.slice(split + 1);
  const binding = Bun.SHA256.hash(body, "hex");
  if (split < 0 || receipt.slice(0, split) !== binding) {
    throw new Error("corrupt observation registration");
  }
  const { registration: launch, request, status } = record(body);
  const identity = record(decoder.decode(read(`${directory}/identity.json`)));
  if (
    status !== "registered" ||
    !isJsonObjectValue(launch) ||
    !isJsonObjectValue(request) ||
    launch.scope !== directory ||
    launch.source !== source ||
    identity.source !== source ||
    identity.v !== 2 ||
    typeof launch.episode !== "string" ||
    launch.episode !== identity.episode ||
    request.declaration !== (identity.seat ?? "stream-v2")
  ) {
    throw new Error("observation source does not match launch registration");
  }
  if (identity.health !== "active" && identity.health !== "sealing" && identity.health !== "sealed") {
    throw new Error("observation capture incomplete");
  }
  return binding;
}

function observedFrames(node: ObserveNode, offset: number): { binding: string; frames: Captured[] } {
  const binding = registration(node);
  const { path, start } = journalPlace(node.directory, offset);
  let bytes = read(path, start);
  if (isPartOfLine(bytes)) {
    bytes = read(path, start, MAX_PIPE_V2_LINE_BYTES);
  }
  return { binding, frames: framesOf(bytes, offset) };
}

export { observedFrames, observePath };
