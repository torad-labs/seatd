import type { Membership } from "@seatd/host/containment-membership.port";
import type { ProcessFacts, Read } from "@seatd/host/process-facts.port";
import { parseProcessStart, type StartForm } from "@seatd/host/process-start";
import type { NamedFile, ProcessOwner, WritableFile } from "./process-observation.types.ts";

/** Entrypoints Claude Code writes for a session another program drives over stream-json: Desktop's and the SDK's. */
const STREAM_JSON_ENTRYPOINTS: ReadonlySet<unknown> = new Set(["claude-desktop", "sdk-cli"]);

/** A seat's own scope; the holder's or the service's shared group is never one. */
const SEAT_SCOPE = /^seatd-spawn-[A-Za-z0-9_.-]+[.]scope$/u;
/** How far the kernel's start may read after the start a process stamped: clock skew and the ctime second. */
const STAMPED_START_SKEW_MS = 5000;
/** How long after the kernel's start a process may still stamp its own start: Claude Code 2.1.330 takes about 2 s. */
const STAMPED_START_LATENCY_MS = 60_000;

/** Raised when a bounded process read or scope proof cannot complete (process exited, unreadable, or invalid scope). */
export class ProcessReadUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProcessReadUnavailableError";
  }
}

/**
 * The value a host read knew. A process that is gone, or a host that did not answer, throws with why: every walk over
 * the reads answers unknown then, never a guess.
 */
export function knownValue<Value>(read: Read<Value>): Value {
  if (read.kind === "known") {
    return read.value;
  }
  if (read.kind === "absent") {
    throw new ProcessReadUnavailableError("a process ended while it was read");
  }
  throw new ProcessReadUnavailableError(read.reason);
}

/** The files whose paths can say whose transcript they are. No transcript is opened by a path too long to be said. */
export function namedFiles(files: readonly WritableFile[]): NamedFile[] {
  return files.filter((file): file is NamedFile => file.path !== undefined);
}

/** The seat's unique scope, or undefined for a seat without one. Any other group throws, as it proves nothing. */
export function seatScopeOf(owner: ProcessOwner): string | undefined {
  if (owner.scope === undefined) {
    return undefined;
  }
  if (!SEAT_SCOPE.test(owner.scope)) {
    throw new ProcessReadUnavailableError("the requested group is not a unique seat scope");
  }
  return owner.scope;
}

/**
 * How an observed process's start (its `identity`) reads in the form a program records it in, written by the host's
 * facts, which know its encoding: undefined for text that is no start, or a form the host does not write.
 */
export function startsWrittenBy(
  facts: ProcessFacts,
): (identity: string, form: StartForm) => string | undefined {
  return (identity: string, form: StartForm): string | undefined => {
    const start = parseProcessStart(identity);
    if (start === undefined) {
      return undefined;
    }
    return facts.startAs(start, form);
  };
}

/**
 * When an observed process began on the wall clock, in ms: its start's second as the host writes it in UTC ctime
 * (`startAs`), which a record another program stamped with its clock can be compared with. Undefined for text that
 * is no start, or where the host cannot date one.
 */
export function startedAtMsOf(
  identity: string,
  startAs: (identity: string, form: StartForm) => string | undefined,
): number | undefined {
  return wallClockMsOf(startAs(identity, "utc-ctime-seconds"));
}

/** A start the host wrote in UTC ctime (`startAs`'s `utc-ctime-seconds`), in ms; undefined for none or no date. */
export function wallClockMsOf(written: string | undefined): number | undefined {
  if (written === undefined) {
    return undefined;
  }
  const startedAtMs = Date.parse(`${written} UTC`);
  if (!Number.isFinite(startedAtMs)) {
    return undefined;
  }
  return startedAtMs;
}

/**
 * Whether `startedAtMs`, the wall-clock ms a process stamped in its own record as it began, is the start of the
 * observed process with this `identity`: the kernel's start is no later than 5 s after the stamp, as a session
 * registry binds a socketless Claude Desktop record, and the stamp no later than 60 s after the kernel's start. A
 * record an earlier process with the pid stamped is dated before this one began, so it never is. False wherever the
 * host cannot date the start.
 */
export function isStampedStart(
  startedAtMs: unknown,
  process: {
    readonly identity: string;
    startAs(identity: string, form: StartForm): string | undefined;
  },
): boolean {
  if (typeof startedAtMs !== "number" || !Number.isFinite(startedAtMs)) {
    return false;
  }
  const kernelMs = startedAtMsOf(process.identity, process.startAs);
  return (
    kernelMs !== undefined &&
    kernelMs <= startedAtMs + STAMPED_START_SKEW_MS &&
    startedAtMs <= kernelMs + STAMPED_START_LATENCY_MS
  );
}

/** Whether a session record is the seatd-pipe bridge's own, which `--agy` and `--codex` mark `bridge: "seatd-pipe"`. */
export function isPipeBridgeRecord(record: Readonly<Record<string, unknown>>): boolean {
  return record.bridge === "seatd-pipe";
}

/**
 * Whether a Claude Code session record is one a program drives over stream-json: the seatd-pipe bridge's
 * (`isPipeBridgeRecord`), Claude Desktop's (`entrypoint: "claude-desktop"`) or one the SDK or Splice's Desktop bridge
 * runs (`entrypoint: "sdk-cli"`). An interactive terminal session writes `entrypoint: "cli"` and is never one, so a
 * terminal Claude still booting never binds as a pipe seat's process.
 */
export function isStreamJsonRecord(record: Readonly<Record<string, unknown>>): boolean {
  return isPipeBridgeRecord(record) || STREAM_JSON_ENTRYPOINTS.has(record.entrypoint);
}

/**
 * Why a seat's leader that is not in its authoritative scope cannot be read as the seat's, by what the host says of
 * it: one still entering its scope is not called outside it.
 */
export const LEADER_NOT_IN_SCOPE: Readonly<Record<Exclude<Membership, "inside">, string>> = {
  outside: "the leader is outside its authoritative seat scope",
  entering: "the leader is not in its authoritative seat scope yet",
  unknown: "the leader's scope membership is unreadable",
};
