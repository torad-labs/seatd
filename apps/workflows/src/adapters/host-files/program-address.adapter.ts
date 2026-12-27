import { lstatSync, readFileSync, unlinkSync } from "node:fs";
import { socketPathIn } from "@seatd/client/fleet-connection";
import { publish, verifyRoot } from "./workflow-files.adapter.ts";

const OWNER_BITS = 0o100;
const MAX_RECORD = 4096;

// Only the daemon holding the root's program writer lease publishes a nonstandard
// address. Bind the record to the actual sealed socket, not just its filename.
function identity(path: string): string {
  const socket = lstatSync(path, { bigint: true });
  const uid = process.getuid?.();
  if (
    !socket.isSocket() ||
    uid === undefined ||
    socket.uid !== BigInt(uid) ||
    Number(socket.mode) % OWNER_BITS !== 0
  ) {
    throw new Error("Expected a private program socket owned by this user");
  }
  return `${socket.dev}:${socket.ino}`;
}

function addressFile(root: string): string {
  return `${root}/program-address.json`;
}

function recordAt(file: string): boolean {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) {
    return false;
  }
  if (
    !stat.isFile() ||
    stat.uid !== process.getuid?.() ||
    stat.nlink !== 1 ||
    stat.mode % OWNER_BITS !== 0 ||
    stat.size > MAX_RECORD
  ) {
    throw new Error("Unsafe program socket record; check the owner and permissions of the daemon root");
  }
  return true;
}

function announceAddress(root: string, path: string): Disposable {
  const file = addressFile(root);
  const exists = recordAt(file);
  const resources = new DisposableStack();
  if (path === socketPathIn(root)) {
    if (exists) {
      unlinkSync(file);
    }
    return resources;
  }
  const bytes = JSON.stringify({ path, identity: identity(path) });
  publish(file, bytes);
  resources.defer(() => {
    if (recordAt(file) && readFileSync(file, "utf8") === bytes) {
      unlinkSync(file);
    }
  });
  return resources;
}

// Never take a token destination from a request or an environment variable.
function externalAddress(root: string): string {
  const file = addressFile(root);
  if (!recordAt(file)) {
    return socketPathIn(root);
  }
  verifyRoot(root);
  const record: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (
    record === null ||
    typeof record !== "object" ||
    !("path" in record) ||
    typeof record.path !== "string" ||
    !record.path.startsWith("/") ||
    !("identity" in record) ||
    identity(record.path) !== record.identity
  ) {
    throw new Error("Program socket changed; reconnect to the current daemon root");
  }
  return record.path;
}

export { announceAddress, externalAddress };
