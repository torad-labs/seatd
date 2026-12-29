import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { isFields, stringMapOf, stringsOf, type TagFields } from "./launch-tag-fields.policy.ts";
import type { HeldTag } from "./seat.types.ts";
import { readIsolatedTag, writeIsolatedTag } from "./seat-isolated-tag.policy.ts";
import { readSeatLaunch, type SeatLaunch, writeSeatLaunch } from "./seat-launch-tag.policy.ts";
import type { SeatOwner, SeatTag } from "./seat-tag.types.ts";

/*
 * A seat's tag: what the terminal holder keeps beside a seat's terminal so that the next daemon can
 * take the seat over (docs/architecture.md). The holder never reads it. It is versioned
 * JSON, read under this rule: a field it does not know is ignored, and a tag it cannot
 * read, such as one a newer release wrote, is reported and its terminal left as it is.
 *
 * The tag is written when the spawn is sent, before the seat's episode opens, so it cannot name the
 * episode. The next daemon finds the episode by the seat and the pid, and reads the scope and the
 * labels from it.
 */

const TAG_KIND = "seat";
const TAG_VERSION = 1;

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
  const args = stringsOf(fields.args, "args");
  if (!args.ok) {
    return args;
  }
  const cwd = pathField(fields, "cwd");
  if (!cwd.ok) {
    return cwd;
  }
  const environment: { env?: Readonly<Record<string, string>> } = {};
  if (fields.env !== undefined) {
    const env = stringMapOf(fields.env, "env");
    if (!env.ok) {
      return env;
    }
    environment.env = env.value;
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

export type { SeatOwner, SeatTag } from "./seat-tag.types.ts";
export function writeSeatTag(tag: SeatTag): HeldTag {
  if (tag.isolation !== undefined) {
    return writeIsolatedTag(tag, tag.isolation);
  }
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
  if (tag.kind === "isolated") {
    return readIsolatedTag(tag);
  }
  if (tag.resourceId !== undefined || tag.isolationMode !== undefined || tag.isolation !== undefined) {
    return err("mixed seat tag");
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
