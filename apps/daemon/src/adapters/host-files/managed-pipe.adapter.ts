import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync, watch } from "node:fs";
import { isActionReceipt } from "@seatd/protocol/action-receipt";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { codeOf } from "@seatd/protocol/thrown-error";
import type { PipeAdapterSpec } from "#features/harnesses/harness.types.ts";
import type { ProcessSpec } from "#features/seats/seat-launcher.port.ts";
import { isJsonRecord } from "#kernel/json-shape.ts";
import type { ManagedIo, ProgramRecord, Registration } from "../../extensions/fleet/managed.port.ts";
import { readPrivateText as read, readBoundedJsonRecord } from "./bounded-record.ts";
import { adapterOf, lastWords, launcherProblem, setWork, start } from "./managed-launcher.adapter.ts";

const MODE_RANGE = 0o1000;
const OWNER_DIR = 0o700;
const OWNER_FILE = 0o600;
const SMALL_RECORD = 4096;
const MAX_RECORD = 67_108_864;
const LEDGER = /^ledger-[1-9]\d*$/u;
const MISSING_IS_NO_RECORD = {
  isExpectedFsError: (error: unknown): boolean => codeOf(error) === "ENOENT",
};
function isPrivate(path: string, kind: "directory" | "socket" | "file"): boolean {
  const metadata = lstatSync(path, { throwIfNoEntry: false });
  if (metadata === undefined) {
    return false;
  }
  const mode = metadata.mode % MODE_RANGE;
  if (metadata.uid !== process.getuid?.()) {
    return false;
  }
  if (kind === "directory") {
    return metadata.isDirectory() && mode === OWNER_DIR;
  }
  if (kind === "socket") {
    return metadata.isSocket() && mode === OWNER_FILE;
  }
  return metadata.isFile() && mode === OWNER_FILE;
}
function ownerToken(directory: string): string {
  if (!(isPrivate(directory, "directory") && isPrivate(`${directory}/actions.sock`, "socket"))) {
    throw new Error("unavailable managed receiver");
  }
  return read(`${directory}/owner.token`, SMALL_RECORD).trim();
}
function credential(directory: string): string {
  return read(`${directory}.seat`, SMALL_RECORD).trim();
}
function launcherPid(directory: string): number | undefined {
  const path = `${directory}/launcher.pid`;
  if (!(isPrivate(directory, "directory") && isPrivate(path, "file"))) {
    return;
  }
  const pid = Number(read(path, SMALL_RECORD));
  if (Number.isSafeInteger(pid) && pid > 0) {
    return pid;
  }
}
/** Whether an earlier try of the same launch, cut off before anything of it was started, left its workspace there. */
function isLeftEmpty(cwd: string): boolean {
  return isPrivate(cwd, "directory") && readdirSync(cwd).length === 0;
}
function prepare(record: Registration): void {
  const { cwd, directory } = record.receipt;
  if (lstatSync(directory, { throwIfNoEntry: false }) !== undefined) {
    throw new Error("managed directory already exists");
  }
  // A session that comes back finds its workspace as it left it. One that is gone is not replaced by an empty one.
  const isMade =
    record.run !== undefined ||
    (record.request.restore === true && lstatSync(cwd, { throwIfNoEntry: false }) !== undefined);
  if (record.request.template.workspace === "isolated" && !(isMade || isLeftEmpty(cwd))) {
    mkdirSync(cwd, { mode: OWNER_DIR });
  }
  if (!statSync(cwd).isDirectory()) {
    throw new Error("not a workspace");
  }
}
function registration(record: Registration): ReturnType<ManagedIo["registration"]> {
  const { directory } = record.receipt;
  if (!isPrivate(directory, "directory")) {
    return;
  }
  const metadata = readBoundedJsonRecord(`${directory}/identity.json`, SMALL_RECORD, MISSING_IS_NO_RECORD);
  if (
    metadata === undefined ||
    metadata.v !== 2 ||
    metadata.source !== record.source ||
    metadata.seat !== record.seat ||
    metadata.episode !== record.source
  ) {
    return;
  }
  const { child, driverGeneration: generation } = metadata;
  if (
    typeof child !== "number" ||
    typeof generation !== "number" ||
    !Number.isSafeInteger(child) ||
    !Number.isSafeInteger(generation) ||
    child < 1 ||
    generation < 0 ||
    !isPrivate(`${directory}/owner.token`, "file")
  ) {
    return;
  }
  return {
    child,
    generation,
    hasEnded: metadata.isSealed === true || metadata.health === "closedUnsealed",
    isReady:
      generation === child &&
      metadata.health === "active" &&
      isPrivate(`${directory}/actions.sock`, "socket"),
  };
}

function exitOf(value: unknown): ProgramRecord["exit"] {
  if (!isJsonRecord(value)) {
    return;
  }
  const { code, signal, isStopped } = value;
  return {
    isStopped: isStopped === true,
    ...(typeof code === "number" && { code }),
    ...(typeof signal === "string" && { signal }),
  };
}
function program(record: Registration): ProgramRecord | undefined {
  const { directory } = record.receipt;
  if (!isPrivate(directory, "directory")) {
    return;
  }
  const saved = readBoundedJsonRecord(`${directory}/program.json`, SMALL_RECORD, MISSING_IS_NO_RECORD);
  if (saved === undefined) {
    return;
  }
  const { pid, start: life } = saved;
  const exit = exitOf(saved.exit);
  return {
    isBridge: saved.isBridge === true,
    ...(typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && { pid }),
    ...(typeof life === "string" && { start: life }),
    ...(exit !== undefined && { exit }),
  };
}
/** A launcher makes its journal's folder itself, before it starts anything, and refuses one that is there. */
function fence(record: Registration): void {
  mkdirSync(record.receipt.directory, { mode: OWNER_DIR, recursive: true });
}

function historicalReceipt(
  path: string,
  record: Registration,
  id: string,
  matches?: (action: JsonValue | undefined) => boolean,
): ActionReceipt | undefined {
  const delta = read(path, MAX_RECORD);
  const boundary = delta.indexOf("\n");
  const text = delta.slice(boundary + 1);
  if (boundary < 0 || Bun.SHA256.hash(text, "hex") !== delta.slice(0, boundary)) {
    throw new Error("invalid action journal");
  }
  const value: JsonValue = JSON.parse(text);
  if (
    !isJsonObjectValue(value) ||
    value.owner !== record.seat ||
    value.source !== record.source ||
    !Array.isArray(value.rows)
  ) {
    throw new Error("wrong action journal");
  }
  for (const entry of value.rows) {
    if (
      isJsonObjectValue(entry) &&
      isActionReceipt(entry.receipt) &&
      entry.receipt.id === id &&
      entry.receipt.sender === record.seat
    ) {
      if (matches !== undefined && matches(entry.action) !== true) {
        throw new Error("managed input does not match the saved delivery");
      }
      return entry.receipt;
    }
  }
}
function history(
  record: Registration,
  id: string,
  options?: { matches(action: JsonValue | undefined): boolean },
): ActionReceipt | null {
  const { directory } = record.receipt;
  if (!isPrivate(directory, "directory")) {
    throw new Error("no private managed history");
  }
  // Every transaction includes just the changed rows. The newest receipt for the key wins.
  const names = readdirSync(directory).filter((name) => LEDGER.test(name));
  for (let i = names.length; i > 0; i -= 1) {
    const found = historicalReceipt(`${directory}/ledger-${i}`, record, id, options?.matches);
    if (found !== undefined) {
      return found;
    }
  }
  return null;
}
function usage(record: Registration, prior?: string): ReturnType<ManagedIo["usage"]> {
  const path = `${record.receipt.directory}/usage.json`;
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (file === undefined) {
    return;
  }
  const stamp = `${file.dev}:${file.ino}:${file.mtimeNs}:${file.size}`;
  if (stamp === prior || !isPrivate(path, "file") || registration(record) === undefined) {
    return;
  }
  const snapshot: JsonValue = JSON.parse(read(path, MAX_RECORD));
  if (!(isJsonObjectValue(snapshot) && Array.isArray(snapshot.records))) {
    throw new Error("invalid managed meter snapshot");
  }
  return { stamp, rows: snapshot.records };
}
function watchUsage(record: Registration, changed: (error?: unknown) => void): () => void {
  const { directory } = record.receipt;
  if (!isPrivate(directory, "directory")) {
    throw new Error("no private managed meter");
  }
  // The launcher replaces the snapshot atomically, so follow the directory, never a stale file descriptor.
  const watcher = watch(directory, { persistent: false }, (_event, name) => {
    if (name === null || name === "usage.json") {
      changed();
    }
  });
  watcher.on("error", changed);
  return (): void => watcher.close();
}

function managedFiles(options: {
  resolveAdapter(program: string): string;
  profileAdapter(program: string): PipeAdapterSpec | undefined;
  root: string;
  env: Readonly<Record<string, string | undefined>>;
}): Pick<
  ManagedIo,
  | "root"
  | "start"
  | "setWork"
  | "launcherProblem"
  | "adapterOf"
  | "lastWords"
  | "prepare"
  | "registration"
  | "program"
  | "fence"
  | "hasJournal"
  | "credential"
  | "launcherPid"
  | "history"
  | "usage"
  | "watchUsage"
> {
  const root = realpathSync(options.root);
  const launcher =
    options.env[SEATD_VARIABLE.managedLauncher.current] ??
    `${process.execPath.slice(0, process.execPath.lastIndexOf("/"))}/seatd-pipe`;
  return {
    root,
    start: (record: Registration, spec: ProcessSpec) => start(record, spec, { ...options, root, launcher }),
    adapterOf: (record: Registration): string | undefined => adapterOf(record, options.profileAdapter),
    launcherProblem: (session: Parameters<ManagedIo["launcherProblem"]>[0]) =>
      launcherProblem(launcher, session),
    lastWords,
    setWork,
    prepare,
    registration,
    program,
    fence,
    hasJournal: (record: Registration): boolean => existsSync(record.receipt.directory),
    credential,
    usage,
    watchUsage,
    launcherPid,
    history,
  };
}

export { managedFiles, ownerToken };
