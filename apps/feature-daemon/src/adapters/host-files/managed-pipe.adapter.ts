import { lstatSync, mkdirSync, readdirSync, realpathSync, statSync, watch } from "node:fs";
import { writePrivateFile } from "@seatd/host/files/private-file";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { isActionReceipt } from "@seatd/protocol/managed-pipes";
import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { ProcessSpec } from "#features/seats/seat-launcher.port.ts";
import type { ManagedIo, Registration } from "../../extensions/fleet/managed.port.ts";
import { readPrivateText as read, readBoundedJsonRecord } from "./bounded-record.ts";

const MODE_RANGE = 0o1000;
const OWNER_DIR = 0o700;
const OWNER_FILE = 0o600;
const SMALL_RECORD = 4096;
const MAX_RECORD = 67_108_864;
const LEDGER = /^ledger-[1-9]\d*$/u;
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
function prepare(record: Registration): void {
  const { cwd, directory } = record.receipt;
  if (lstatSync(directory, { throwIfNoEntry: false }) !== undefined) {
    throw new Error("managed directory already exists");
  }
  if (record.request.template.workspace === "isolated") {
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
  const metadata = readBoundedJsonRecord(`${directory}/identity.json`, SMALL_RECORD, {
    isExpectedFsError: (error: unknown) =>
      error instanceof Error && "code" in error && error.code === "ENOENT",
  });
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
function adapterForLaunch(raw: string, resolve: (program: string) => string): string {
  if (!raw.trimStart().startsWith("{")) {
    return raw;
  }
  const adapter: JsonValue = JSON.parse(raw);
  if (!isJsonObjectValue(adapter) || adapter.kind !== "executable") {
    return raw;
  }
  if (!Array.isArray(adapter.argv) || typeof adapter.argv[0] !== "string") {
    throw new Error("invalid executable adapter");
  }
  const [program, ...args] = adapter.argv;
  return JSON.stringify({ ...adapter, argv: [resolve(program), ...args] });
}
function start(
  record: Registration,
  spec: ProcessSpec,
  options: { root: string; launcher: string; resolveAdapter(program: string): string },
): ReturnType<ManagedIo["start"]> {
  const { directory } = record.receipt;
  const { scope, owner } = spec;
  if (scope === undefined || !options.launcher.startsWith("/") || Bun.which(options.launcher) === null) {
    throw new Error("no supervised launcher");
  }
  const adapter = adapterForLaunch(record.request.template.adapter, options.resolveAdapter);
  // Keep the original credential outside the receipt, task and action journal. Adoption restores it.
  const saved = writePrivateFile(`${directory}.seat`, new TextEncoder().encode(owner.token), {
    mode: OWNER_FILE,
    unique: crypto.randomUUID(),
  });
  if (!saved.ok || saved.value.folderSync !== "confirmed") {
    throw new Error("could not persist seat credential");
  }
  const child = Bun.spawn(
    [
      ...scope.argvPrefix,
      options.launcher,
      "--managed-v2",
      directory,
      "--name",
      owner.seat,
      "--root",
      options.root,
      "--",
      spec.executable,
      ...spec.args,
    ],
    {
      cwd: spec.cwd,
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
      env: {
        ...spec.env,
        [SEATD_VARIABLE.managedAdapter.current]: adapter,
        [SEATD_VARIABLE.managedSource.current]: record.source,
        [SEATD_VARIABLE.managedEpisode.current]: record.source,
      },
    },
  );
  // Keep stdin open, but never send a first line; only the receiver drives the child.
  return {
    pid: child.pid,
    exited: child.exited.finally(() => {
      child.stdin.end();
    }),
  };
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
  root: string;
  env: Readonly<Record<string, string | undefined>>;
}): Pick<
  ManagedIo,
  | "root"
  | "start"
  | "prepare"
  | "registration"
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
    start: (record: Registration, spec: ProcessSpec) =>
      start(record, spec, { root, launcher, resolveAdapter: options.resolveAdapter }),
    prepare,
    registration,
    credential,
    usage,
    watchUsage,
    launcherPid,
    history,
  };
}

export { managedFiles, ownerToken };
