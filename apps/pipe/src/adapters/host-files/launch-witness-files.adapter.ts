import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mintLaunchTokenSync } from "./launch-token.adapter.ts";
import {
  appendPrivateRecordSync,
  type RecordMaking,
  type RecordWrite,
  readPrivateRecordSync,
} from "./private-record.adapter.ts";
import { replacePrivateFileSync } from "./replace-file.adapter.ts";

/*
 * Each hook invocation gets an empty private arrival file, and before it its record that no stop was begun on it.
 * A name binds to that invocation, not its command text. A second claimant appends; shared names authorize no stop.
 *
 * What is read back is read as a private record (`private-record.adapter.ts`): no link is followed, nothing that is
 * not a regular file of this user is read, and nothing past a bound. What could not be read that way throws, and is
 * never taken for a record that is not there.
 *
 * A binding and an arrival are written as private records too, by that file's one rule: the hook's bindings here, and
 * the arrival by the program the launch's shell asks to write it (`acp-launch-start.adapter.ts`), never by the shell
 * itself. What could not be written that way is not written anywhere, and a launch with no binding or no arrival is
 * one no stop is made of.
 */
const PRIVATE_FOLDER = 0o700;
const PRIVATE_FILE = 0o600;
const TOKEN = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const CALL_NAME = /^[\w-]{1,128}$/u;
const TASK_NAME = /^[\w-]{1,128}\/task-\d+$/u;
/** The longest a binding or an arrival record can be: a name many launches claim, each on a line of its own. */
const RECORD_BYTES = 65_536;

interface LaunchWitnessFiles {
  readonly hooksJson: string;
  readonly shims: readonly { readonly name: string; readonly script: string }[];
  /**
   * What the folder is of (`acp-carried-launches.policy.ts`), in place before the hook can run; none for a folder
   * that is removed whole with its connection.
   */
  readonly ownerJson?: string | undefined;
}

function readIfPresent(path: string): string | undefined {
  const read = readPrivateRecordSync(path, RECORD_BYTES);
  if (read.kind === "refused") {
    throw new Error(`a launch record could not be read: ${read.why}`);
  }
  if (read.kind === "absent") {
    return undefined;
  }
  return read.text;
}

function createLaunchWitnessDirSync(root: string, name: string, files: LaunchWitnessFiles): string {
  const dir = `${root}/${name}`;
  mkdirSync(dir, { mode: PRIVATE_FOLDER });
  try {
    for (const folder of [".agents", "bin", "names", "launches", "unsignalled", "rows"]) {
      mkdirSync(`${dir}/${folder}`, { mode: PRIVATE_FOLDER });
    }
    if (files.ownerJson !== undefined) {
      // Whole or absent: a folder whose maker died here has no owner record, and is nobody's to take.
      replacePrivateFileSync(`${dir}/owner.json`, files.ownerJson);
    }
    writeFileSync(`${dir}/.agents/hooks.json`, files.hooksJson, { mode: PRIVATE_FILE });
    for (const shim of files.shims) {
      writeFileSync(`${dir}/bin/${shim.name}`, shim.script, { mode: PRIVATE_FOLDER });
    }
  } catch (error: unknown) {
    removeLaunchWitnessDirSync(dir);
    throw error;
  }
  return dir;
}

interface CallNames {
  readonly token: string;
  readonly names: readonly string[];
}

interface AnnouncedCall {
  readonly conversationId: string;
  readonly callId: string;
  readonly names: readonly string[];
  readonly command: string;
}

/** Publish the record before allowing the command; a reader never sees a partially written descriptor. */
function publish(path: string, contents: string): void {
  const pending = `${path}.${process.pid}.new`;
  writeFileSync(pending, contents, { mode: PRIVATE_FILE });
  renameSync(pending, path);
}

/**
 * An already-running translator calls the same installed executable pathname after a manual upgrade. Its hook
 * has no format flag. Write what its still-running shim reads, not the new event format. The single-announcement
 * layout has a doubt/ directory; its shims scan calls/ by prefix, so its staging name must remain hidden.
 */
function announceLegacyLaunchSync(dir: string, call: AnnouncedCall): void {
  const name = `${call.conversationId}.${call.callId}`;
  const path = `${dir}/calls/${name}`;
  const legacyNames = call.names.map((alias) => alias.replace("/", "-"));
  if (existsSync(`${dir}/doubt`)) {
    const pending = `${dir}/calls/.${name}.${process.pid}.new`;
    writeFileSync(pending, `${legacyNames.join(" ")}\n${call.command}`, { mode: PRIVATE_FILE });
    renameSync(pending, path);
  } else {
    writeFileSync(`${path}.cmd`, call.command, { mode: PRIVATE_FILE });
    publish(`${path}.id`, `${legacyNames.join("\n")}\n`);
  }
}

/** Raw Desktop names stay distinct even on case-insensitive filesystems. */
function namePath(dir: string, name: string): string {
  const digest = new Bun.CryptoHasher("sha256").update(name).digest("hex");
  if (name.includes("/")) {
    return `${dir}/names/task.${digest}`;
  }
  return `${dir}/names/call.${digest}`;
}

/** Appends to the record at `path`, in the witness folder's `folder`, as a private record is written. */
function appendIn(
  place: { readonly dir: string; readonly folder: "names" | "launches"; readonly path: string },
  write: { readonly text: string; readonly making: RecordMaking },
): RecordWrite {
  return appendPrivateRecordSync(
    { folders: [place.dir, `${place.dir}/${place.folder}`], path: place.path },
    write,
  );
}

/** Throws for a record the hook could not write as a private record, so it allows no command it has no record of. */
function mustBeWritten(wrote: RecordWrite): void {
  if (wrote.kind === "absent") {
    throw new Error("a launch record could not be written: its folder is not there");
  }
  if (wrote.kind === "refused") {
    throw new Error(`a launch record could not be written: ${wrote.why}`);
  }
}

/** The hook's write of a launch: its record of no stop where one can be made, its arrival record, then its bindings. */
function announceLaunchSync(dir: string, call: AnnouncedCall): string {
  const token = mintLaunchTokenSync(dir);
  const empty = { text: "", making: "new" } as const;
  mustBeWritten(appendIn({ dir, folder: "launches", path: `${dir}/launches/${token}` }, empty));
  const binding = `${token} ${call.names.join(" ")}\n`;
  for (const name of call.names) {
    mustBeWritten(
      appendIn({ dir, folder: "names", path: namePath(dir, name) }, { text: binding, making: "either" }),
    );
  }
  return token;
}

/**
 * Appends an arrival to the record the hook made for the invocation `token`: `absent` when the hook made none, so
 * nothing is recorded for a launch it did not announce.
 */
function recordLaunchArrivalSync(dir: string, token: string, arrival: string): RecordWrite {
  if (!TOKEN.test(token)) {
    return { kind: "refused", why: "it names no launch" };
  }
  return appendIn(
    { dir, folder: "launches", path: `${dir}/launches/${token}` },
    { text: arrival, making: "kept" },
  );
}

interface SoleBinding {
  readonly token: string;
  /** The call the hook was asked about: the first name of every binding. */
  readonly callId: string;
  readonly names: readonly string[];
  readonly line: string;
}

/** One binding as it is recorded under `name`; nothing for a line that is no binding of that name. */
function bindingIn(line: string, name: string): Omit<SoleBinding, "line"> | undefined {
  const [token, ...names] = line.split(" ");
  const [callId] = names;
  if (
    token === undefined ||
    !TOKEN.test(token) ||
    callId === undefined ||
    !CALL_NAME.test(callId) ||
    !names.includes(name) ||
    !names.every((part) => CALL_NAME.test(part) || TASK_NAME.test(part))
  ) {
    return undefined;
  }
  return { token, callId, names };
}

/**
 * What is recorded under a name, read whole: its one binding; `ambiguous` when more than one launch claims the name
 * (a second claimant never replaces the first); `unreadable` when what is there is cut short or is no binding, so
 * that it is never taken for a name nothing was recorded under; nothing when no record is there at all.
 */
function soleBindingOf(dir: string, name: string): SoleBinding | "ambiguous" | "unreadable" | undefined {
  const binding = readIfPresent(namePath(dir, name));
  if (binding === undefined) {
    return undefined;
  }
  if (!binding.endsWith("\n")) {
    return "unreadable";
  }
  if (binding.indexOf("\n") !== binding.length - 1) {
    return "ambiguous";
  }
  const sole = bindingIn(binding.slice(0, -1), name);
  if (sole === undefined) {
    return "unreadable";
  }
  return { ...sole, line: binding };
}

/**
 * Every launch recorded under a name, by its token: one for a name one launch claims, more for a name several do.
 * `unreadable` when any of what is there is cut short or is no binding, since the launch it would name is then not
 * known; nothing when no record is there at all. It says what a name may stand for, and binds nothing.
 */
function readLaunchClaimantsSync(dir: string, name: string): readonly string[] | "unreadable" | undefined {
  const bindings = readIfPresent(namePath(dir, name));
  if (bindings === undefined) {
    return undefined;
  }
  if (!bindings.endsWith("\n")) {
    return "unreadable";
  }
  const tokens = new Set<string>();
  for (const line of bindings.slice(0, -1).split("\n")) {
    const binding = bindingIn(line, name);
    if (binding === undefined) {
      return "unreadable";
    }
    tokens.add(binding.token);
  }
  return [...tokens];
}

function callNamesOf(dir: string, name: string): CallNames | "ambiguous" | undefined {
  const sole = soleBindingOf(dir, name);
  if (sole === undefined || sole === "unreadable") {
    // A record that is not whole names no launch here, as before: nothing is watched or closed through it.
    return undefined;
  }
  if (sole === "ambiguous") {
    return sole;
  }
  // Closing this call must not close a different call in Desktop's drawer via a shared alias.
  const unique = sole.names.filter(
    (alias) => alias === name || readIfPresent(namePath(dir, alias)) === sole.line,
  );
  return { token: sole.token, names: unique };
}

/** What is recorded under a name `agy` gave, as far as a launch is bound by it: unreadable is never absent. */
type BindingRead<Found> = Found | "ambiguous" | "unreadable" | undefined;

/**
 * The one launch recorded under a name, by its token, with the call the hook was asked about when it recorded it
 * (the binding's own first name, whichever name it is read under) and the task it announced it as, when told a step.
 */
function readLaunchBindingSync(
  dir: string,
  name: string,
): BindingRead<{ readonly token: string; readonly callId: string; readonly task: string | undefined }> {
  const sole = soleBindingOf(dir, name);
  if (sole === undefined || sole === "ambiguous" || sole === "unreadable") {
    return sole;
  }
  return { token: sole.token, callId: sole.callId, task: sole.names.find((part) => TASK_NAME.test(part)) };
}

/**
 * The call a name was announced with, by the one binding that claims the name. It is read from that binding itself,
 * so it is known even when the call's own id was announced again since and no longer names one launch.
 */
function readLaunchCallSync(dir: string, name: string): BindingRead<string> {
  const sole = readLaunchBindingSync(dir, name);
  if (typeof sole === "object") {
    return sole.callId;
  }
  return sole;
}

/** The token of the one launch a name was announced with; `ambiguous` when more than one launch claims the name. */
function readLaunchTokenSync(dir: string, name: string): BindingRead<string> {
  const sole = readLaunchBindingSync(dir, name);
  if (typeof sole === "object") {
    return sole.token;
  }
  return sole;
}
/** What the launch's own shell appended to its arrival file; nothing when the hook made no such launch. */
function readLaunchArrivalsSync(dir: string, token: string): string | undefined {
  if (!TOKEN.test(token)) {
    return undefined;
  }
  return readIfPresent(`${dir}/launches/${token}`);
}
interface LaunchRecord extends CallNames {
  readonly arrivals: string;
}

function readLaunchRecordSync(dir: string, name: string): LaunchRecord | "ambiguous" | undefined {
  const call = callNamesOf(dir, name);
  if (call === undefined || call === "ambiguous") {
    return call;
  }
  return {
    ...call,
    arrivals: readIfPresent(`${dir}/launches/${call.token}`) ?? "",
  };
}

function removeLaunchWitnessDirSync(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export type { LaunchWitnessFiles };
export {
  announceLaunchSync,
  announceLegacyLaunchSync,
  createLaunchWitnessDirSync,
  readLaunchArrivalsSync,
  readLaunchBindingSync,
  readLaunchCallSync,
  readLaunchClaimantsSync,
  readLaunchRecordSync,
  readLaunchTokenSync,
  recordLaunchArrivalSync,
  removeLaunchWitnessDirSync,
};
