import { type Fields, optional, readFields, readText } from "@seatd/pipe-plan/profile-fields";
import { err, ok, type Result } from "#kernel/result.ts";
import { readCommandGrammar } from "./configured-command.policy.ts";
import { messageOf, readFlagList, readTemplate } from "./configured-profile-fields.policy.ts";
import type { HarnessProfile, PaneDialog } from "./harness.types.ts";
import { MESSAGE_PACING_KEYS, PATTERN_KEYS, SESSION_KEYS } from "./profile-keys.policy.ts";
import type { SessionFlags } from "./session-flags.policy.ts";

/** The pattern flags a profile may set. `g` and `y` are left out: they make a pattern remember where it last matched. */
const PATTERN_FLAGS = "imsu";
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/u;

function readEndpointEnv(raw: unknown): Result<string, string> {
  if (typeof raw === "string" && ENV_KEY.test(raw)) {
    return ok(raw);
  }
  return err("endpointEnv must be an environment variable's name");
}

function readMessageChannel(raw: unknown): Result<"claudePeer", string> {
  if (raw === "claudePeer") {
    return ok(raw);
  }
  return err("messageChannel must be 'claudePeer' or null");
}

function readPattern(raw: unknown, at: string): Result<RegExp, string> {
  const fields = readFields(raw, { at, keys: PATTERN_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const source = readText(fields.value.source, `${at}.source`);
  if (!source.ok) {
    return source;
  }
  const flags = fields.value.flags ?? "";
  const isKnownFlags =
    typeof flags === "string" &&
    [...flags].every((flag, index) => PATTERN_FLAGS.includes(flag) && flags.indexOf(flag) === index);
  if (!isKnownFlags) {
    return err(`${at}.flags must be drawn once each from '${PATTERN_FLAGS}'`);
  }
  try {
    return ok(new RegExp(source.value, flags));
  } catch (compileError) {
    return err(`${at} does not compile: ${messageOf(compileError, "invalid")}`);
  }
}

function readSessionExtras(
  sessions: Fields,
): Result<Pick<SessionFlags, "attachedIdFlags" | "forkSwitches" | "grammar">, string> {
  const attachedIdFlags = optional(sessions.attachedIdFlags, (present) =>
    readFlagList(present, "sessions.attachedIdFlags"),
  );
  if (!attachedIdFlags.ok) {
    return attachedIdFlags;
  }
  const forkSwitches = optional(sessions.forkSwitches, (present) =>
    readFlagList(present, "sessions.forkSwitches"),
  );
  if (!forkSwitches.ok) {
    return forkSwitches;
  }
  const grammar = optional(sessions.grammar, readCommandGrammar);
  if (!grammar.ok) {
    return grammar;
  }
  if (sessions.isRunningSessionAsked !== undefined && typeof sessions.isRunningSessionAsked !== "boolean") {
    return err("sessions.isRunningSessionAsked must be a boolean");
  }
  return ok({
    attachedIdFlags: attachedIdFlags.value,
    forkSwitches: forkSwitches.value,
    grammar: grammar.value,
  });
}

export function readDialogs(raw: unknown): Result<readonly PaneDialog[], string> {
  if (!Array.isArray(raw)) {
    return err("dialogs must be a list of dialogs, each a list of patterns");
  }
  const dialogs: PaneDialog[] = [];
  for (const [index, dialog] of raw.entries()) {
    if (!Array.isArray(dialog) || dialog.length === 0) {
      return err(`dialogs[${index}] must be a non-empty list of patterns`);
    }
    const patterns: RegExp[] = [];
    for (const [patternIndex, pattern] of dialog.entries()) {
      const read = readPattern(pattern, `dialogs[${index}][${patternIndex}]`);
      if (!read.ok) {
        return read;
      }
      patterns.push(read.value);
    }
    dialogs.push(patterns);
  }
  return ok(dialogs);
}

export function readSessions(raw: unknown): Result<Omit<SessionFlags, "isRunningSessionAsked">, string> {
  if (raw === undefined || raw === null) {
    return ok({ pin: undefined, idFlags: [], switches: [], resume: undefined, continueArgs: undefined });
  }
  const fields = readFields(raw, { at: "sessions", keys: SESSION_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const sessions = fields.value;
  const pin = optional(sessions.pin, (present) =>
    readTemplate(present, { at: "sessions.pin", isSessionNamed: true }),
  );
  if (!pin.ok) {
    return pin;
  }
  const idFlags = optional(sessions.idFlags, (present) => readFlagList(present, "sessions.idFlags"));
  if (!idFlags.ok) {
    return idFlags;
  }
  const switches = optional(sessions.switches, (present) => readFlagList(present, "sessions.switches"));
  if (!switches.ok) {
    return switches;
  }
  const resume = optional(sessions.resume, (present) =>
    readTemplate(present, { at: "sessions.resume", isSessionNamed: true }),
  );
  if (!resume.ok) {
    return resume;
  }
  const continueArgs = optional(sessions.continue, (present) =>
    readTemplate(present, { at: "sessions.continue", isSessionNamed: false }),
  );
  if (!continueArgs.ok) {
    return continueArgs;
  }
  if (continueArgs.value !== undefined && resume.value === undefined) {
    return err("sessions.continue needs sessions.resume");
  }
  const extras = readSessionExtras(sessions);
  if (!extras.ok) {
    return extras;
  }
  return ok({
    pin: pin.value,
    idFlags: idFlags.value ?? [],
    switches: switches.value ?? [],
    resume: resume.value,
    continueArgs: continueArgs.value,
    ...extras.value,
  });
}

export function readMessagePacing(
  raw: unknown,
): Result<NonNullable<HarnessProfile["messagePacing"]>, string> {
  const fields = readFields(raw, {
    at: "messagePacing",
    keys: MESSAGE_PACING_KEYS,
  });
  if (!fields.ok) {
    return fields;
  }
  const { minIntervalMs, duplicateWindowMs, maxOutstanding } = fields.value;
  if (typeof minIntervalMs !== "number" || !Number.isFinite(minIntervalMs) || minIntervalMs <= 0) {
    return err("messagePacing.minIntervalMs must be a positive finite number");
  }
  if (typeof duplicateWindowMs !== "number" || !Number.isFinite(duplicateWindowMs) || duplicateWindowMs < 0) {
    return err("messagePacing.duplicateWindowMs must be a finite nonnegative number");
  }
  if (typeof maxOutstanding !== "number" || !Number.isSafeInteger(maxOutstanding) || maxOutstanding <= 0) {
    return err("messagePacing.maxOutstanding must be a positive safe integer");
  }
  return ok({ minIntervalMs, duplicateWindowMs, maxOutstanding });
}

export { readEndpointEnv, readMessageChannel, readPattern };
