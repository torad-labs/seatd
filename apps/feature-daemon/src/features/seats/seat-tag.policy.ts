import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { isJsonRecord } from "#kernel/json-shape.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { HeldTag } from "./seat.types.ts";
import { readSeatLaunch, type SeatLaunch, writeSeatLaunch } from "./seat-launch-tag.policy.ts";

/*
 * A seat's tag: what the terminal holder keeps beside a seat's terminal so that the next daemon can
 * take the seat over (20-terminal-holder.md section 6.2). The holder never reads it. It is versioned
 * JSON, read under doc 19's compatibility rule: a field it does not know is ignored, and a tag it cannot
 * read, such as one a newer release wrote, is reported and its terminal left as it is.
 *
 * The tag is written when the spawn is sent, before the seat's episode opens, so it cannot name the
 * episode. The next daemon finds the episode by the seat and the pid, and reads the scope and the
 * labels from it.
 */

const TAG_KIND = "seat";
const TAG_VERSION = 1;

interface TagFields {
  readonly [field: string]: HeldTag;
}

function isFields(tag: HeldTag): tag is TagFields {
  return isJsonRecord(tag);
}

function stringField(fields: TagFields, name: string): Result<string, string> {
  const value = fields[name];
  if (typeof value !== "string") {
    return err(`its ${name} is not a string`);
  }
  return ok(value);
}

function pathField(fields: TagFields, name: string): Result<AbsolutePath, string> {
  const raw = stringField(fields, name);
  if (!raw.ok) {
    return raw;
  }
  const path = parseAbsolutePath(raw.value);
  if (!path.ok) {
    return err(`its ${name} is not an absolute path`);
  }
  return ok(path.value);
}

function argsField(fields: TagFields): Result<readonly string[], string> {
  const { args } = fields;
  if (!Array.isArray(args)) {
    return err("its args are not a list");
  }
  const strings: string[] = [];
  for (const arg of args) {
    if (typeof arg !== "string") {
      return err("its args are not all strings");
    }
    strings.push(arg);
  }
  return ok(strings);
}

function ownerOf(fields: TagFields): Result<SeatOwner, string> {
  const rawSeat = stringField(fields, "seat");
  if (!rawSeat.ok) {
    return rawSeat;
  }
  const seat = parseSeatName(rawSeat.value);
  if (!seat.ok) {
    return err("its seat is not a seat name");
  }
  const token = stringField(fields, "token");
  if (!token.ok) {
    return token;
  }
  const { isShell } = fields;
  if (typeof isShell !== "boolean") {
    return err("its isShell is not a boolean");
  }
  const recovery: { recoveryAttempt?: string; launch?: SeatLaunch } = {};
  if (fields.recoveryAttempt !== undefined) {
    if (typeof fields.recoveryAttempt !== "string") {
      return err("its recoveryAttempt is not a string");
    }
    recovery.recoveryAttempt = fields.recoveryAttempt;
  }
  if (fields.launch !== undefined) {
    const launch = readSeatLaunch(fields.launch);
    if (!launch.ok) {
      return launch;
    }
    recovery.launch = launch.value;
  }
  return ok({ seat: seat.value, token: token.value, isShell, ...recovery });
}

function launchOf(fields: TagFields, owner: SeatOwner): Result<SeatTag, string> {
  const executable = pathField(fields, "executable");
  if (!executable.ok) {
    return executable;
  }
  const args = argsField(fields);
  if (!args.ok) {
    return args;
  }
  const cwd = pathField(fields, "cwd");
  if (!cwd.ok) {
    return cwd;
  }
  const { env } = fields;
  const environment: { env?: Readonly<Record<string, string>> } = {};
  if (env !== undefined) {
    if (!isFields(env)) {
      return err("its env is not a string map");
    }
    const entries: [string, string][] = [];
    for (const [key, value] of Object.entries(env)) {
      if (typeof value !== "string") {
        return err("its env is not a string map");
      }
      entries.push([key, value]);
    }
    environment.env = Object.fromEntries(entries);
  }
  return ok({ ...owner, executable: executable.value, args: args.value, cwd: cwd.value, ...environment });
}

function optionalFieldsOf(tag: SeatTag): {
  env?: Readonly<Record<string, string>>;
  recoveryAttempt?: string;
  launch?: HeldTag;
} {
  const fields: { env?: Readonly<Record<string, string>>; recoveryAttempt?: string; launch?: HeldTag } = {};
  if (tag.launch !== undefined) {
    fields.launch = writeSeatLaunch(tag.launch);
  }
  if (tag.env !== undefined) {
    fields.env = tag.env;
  }
  if (tag.recoveryAttempt !== undefined) {
    fields.recoveryAttempt = tag.recoveryAttempt;
  }
  return fields;
}

/** The seat a process runs, as the spawn knows it before the process starts. */
export interface SeatOwner {
  readonly seat: SeatName;
  /** The token the process carries in its environment, which the next daemon accepts again. */
  readonly token: string;
  readonly isShell: boolean;
  /** Identifies one automatic restoration across crashes, before its episode opens. */
  readonly recoveryAttempt?: string | undefined;
  /** What the caller asked the launch for, which the daemon that takes the seat over keeps. */
  readonly launch?: SeatLaunch | undefined;
}

/** What a tag holds: the seat, and the launch the transcript lookup reads where the process works from. */
export interface SeatTag extends SeatOwner {
  readonly env?: Readonly<Record<string, string>>;
  readonly executable: AbsolutePath;
  readonly args: readonly string[];
  readonly cwd: AbsolutePath;
}

export function writeSeatTag(tag: SeatTag): HeldTag {
  return {
    kind: TAG_KIND,
    version: TAG_VERSION,
    seat: tag.seat,
    token: tag.token,
    isShell: tag.isShell,
    executable: tag.executable,
    args: [...tag.args],
    cwd: tag.cwd,
    ...optionalFieldsOf(tag),
  };
}

/** Reads a tag this release wrote, or says why it cannot: a tag of another kind or version, or one that is malformed. */
export function readSeatTag(tag: HeldTag): Result<SeatTag, string> {
  if (!isFields(tag)) {
    return err("the tag is not an object");
  }
  if (tag.kind !== TAG_KIND) {
    return err("the tag is not a seat's");
  }
  if (tag.version !== TAG_VERSION) {
    return err(
      `the tag is version ${JSON.stringify(tag.version)}, and this release reads version ${TAG_VERSION}`,
    );
  }
  const owner = ownerOf(tag);
  if (!owner.ok) {
    return err(`the tag is malformed: ${owner.error}`);
  }
  const read = launchOf(tag, owner.value);
  if (!read.ok) {
    return err(`the tag is malformed: ${read.error}`);
  }
  return read;
}
