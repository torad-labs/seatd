import { readPipeHarnessMap, readPipeModelSwitch, readPipeModelSwitches } from "@seatd/pipe-plan/profile";
import { type Fields, isFields, optional, readFields, readTextList } from "@seatd/pipe-plan/profile-fields";
import { err, ok, type Result } from "#kernel/result.ts";
import type { HarnessProfile, PipeAdapterSpec } from "./harness.types.ts";
import type { PipeInbox, PipeLineTemplate, PipeSlotValues } from "./pipe-inbox.types.ts";
import { readRecords } from "./pipe-inbox-records.policy.ts";
import { readPipeTurn } from "./pipe-turn.policy.ts";
import { readTerminalTurn } from "./profile-activity-records.policy.ts";
import { PIPE_INBOX_KEYS } from "./profile-keys.policy.ts";

/*
 * `pipeInbox` (docs/harness-profiles.md section 14): what a pipe seat's inbox knows about its program, as profile data, so a
 * program that changes what it reads or writes needs only its profile. It names the lines seatd puts into the
 * program's input, each a JSON object whose string values `{text}`, `{uuid}`, `{request}` and `{toolUse}` take the
 * words, the message's uuid, seatd's request id and a running tool use's id; `program`, what a message's line also
 * holds when no person wrote it; and the records of the program's
 * transcript that say what became of a message: `started` (a turn of its own began on it), `absorbed` (the running
 * turn took it in), `dropped` (the program let it go unrun) and `queued` (its words wait in the program's queue);
 * `dequeued`, a record naming nothing that says a message left the queue, which ends a cancel's wait; and
 * `toolStarted` and `toolEnded`, which say which tool uses still run. The records' rules are
 * pipe-inbox-records.policy.ts.
 */

const TEXT_SLOT = "{text}";
const UUID_SLOT = "{uuid}";
const REQUEST_SLOT = "{request}";
const TOOL_USE_SLOT = "{toolUse}";
const SLOTS = [TEXT_SLOT, UUID_SLOT, REQUEST_SLOT, TOOL_USE_SLOT] as const;

type Slot = (typeof SLOTS)[number];

function slotCount(raw: unknown, slot: Slot): number {
  if (raw === slot) {
    return 1;
  }
  if (Array.isArray(raw)) {
    return raw.reduce((count: number, member: unknown) => count + slotCount(member, slot), 0);
  }
  if (isFields(raw)) {
    return Object.values(raw).reduce((count: number, member: unknown) => count + slotCount(member, slot), 0);
  }
  return 0;
}

function readTemplate(
  raw: unknown,
  options: { readonly at: string; readonly slots: readonly Slot[] },
): Result<PipeLineTemplate, string> {
  if (!isFields(raw)) {
    return err(`${options.at} must be a JSON object`);
  }
  for (const slot of SLOTS) {
    const wanted = Number(options.slots.includes(slot));
    if (slotCount(raw, slot) !== wanted) {
      return err(`${options.at} must hold ${slot} as a string value ${wanted} time(s)`);
    }
  }
  return ok(raw);
}

function readMs(raw: unknown, at: string): Result<number, string> {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
    return err(`${at} must be a whole number of milliseconds above 0`);
  }
  return ok(raw);
}

/** A line the program may do without: absent, seatd never writes it. */
function readOptionalLine(
  raw: unknown,
  options: { readonly at: string; readonly slots: readonly Slot[] },
): Result<PipeLineTemplate | undefined, string> {
  if (raw === undefined) {
    return ok(undefined);
  }
  return readTemplate(raw, options);
}

function readLines(
  fields: Fields,
): Result<Pick<PipeInbox, "message" | "sendNow" | "program" | "cancel" | "interrupt" | "detach">, string> {
  const message = readTemplate(fields.message, { at: "pipeInbox.message", slots: [TEXT_SLOT, UUID_SLOT] });
  if (!message.ok) {
    return message;
  }
  const sendNow = readTemplate(fields.sendNow, { at: "pipeInbox.sendNow", slots: [TEXT_SLOT, UUID_SLOT] });
  if (!sendNow.ok) {
    return sendNow;
  }
  const program = readOptionalLine(fields.program, { at: "pipeInbox.program", slots: [] });
  if (!program.ok) {
    return program;
  }
  const cancel = readTemplate(fields.cancel, { at: "pipeInbox.cancel", slots: [UUID_SLOT, REQUEST_SLOT] });
  if (!cancel.ok) {
    return cancel;
  }
  const interrupt = readOptionalLine(fields.interrupt, { at: "pipeInbox.interrupt", slots: [REQUEST_SLOT] });
  if (!interrupt.ok) {
    return interrupt;
  }
  const detach = readOptionalLine(fields.detach, {
    at: "pipeInbox.detach",
    slots: [TOOL_USE_SLOT, REQUEST_SLOT],
  });
  if (!detach.ok) {
    return detach;
  }
  return ok({
    message: message.value,
    sendNow: sendNow.value,
    ...(program.value !== undefined && { program: program.value }),
    cancel: cancel.value,
    ...(interrupt.value !== undefined && { interrupt: interrupt.value }),
    ...(detach.value !== undefined && { detach: detach.value }),
  });
}

function readPipeInbox(raw: unknown): Result<PipeInbox, string> {
  const fields = readFields(raw, { at: "pipeInbox", keys: PIPE_INBOX_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const lines = readLines(fields.value);
  if (!lines.ok) {
    return lines;
  }
  const cancelSettleMs = readMs(fields.value.cancelSettleMs, "pipeInbox.cancelSettleMs");
  if (!cancelSettleMs.ok) {
    return cancelSettleMs;
  }
  const queuedAfterMs = readMs(fields.value.queuedAfterMs, "pipeInbox.queuedAfterMs");
  if (!queuedAfterMs.ok) {
    return queuedAfterMs;
  }
  const records = readRecords(fields.value.records);
  if (!records.ok) {
    return records;
  }
  return ok({
    ...lines.value,
    cancelSettleMs: cancelSettleMs.value,
    queuedAfterMs: queuedAfterMs.value,
    records: records.value,
  });
}

function readBypassArgs(raw: unknown): Result<readonly string[], string> {
  const list = readTextList(raw, "bypassArgs");
  if (!list.ok) {
    return list;
  }
  if (list.value.length === 0) {
    return err("bypassArgs must not be empty");
  }
  return list;
}

/** The definition is `seatd-pipe`'s to check: a kind it learns must not need another daemon. */
function readPipeAdapter(raw: unknown): Result<PipeAdapterSpec, string> {
  if (typeof raw === "string" && raw.trim().length > 0) {
    return ok(raw);
  }
  if (isFields(raw) && typeof raw.kind === "string") {
    return ok(raw);
  }
  return err("pipeAdapter must be an adapter's name or a definition with its kind");
}

type PipeSection =
  | "pipeAdapter"
  | "terminalTurn"
  | "pipeTurn"
  | "pipeUsage"
  | "pipeInbox"
  | "pipeModelSwitch"
  | "pipeModelSwitches"
  | "pipeHarnessMap"
  | "bypassArgs";

/**
 * What a pipe seat of the program takes from seatd: a person's own turn, its inbox's lines and records, and how the
 * launcher swaps the program when Desktop switches to a model another program serves.
 */
function readPipeSections(profile: Fields): Result<Pick<HarnessProfile, PipeSection>, string> {
  const pipeUsage = profile.pipeUsage ?? undefined;
  if (pipeUsage !== undefined && pipeUsage !== "turn") {
    return err("pipeUsage must be 'turn' or null");
  }
  const pipeAdapter = optional(profile.pipeAdapter, readPipeAdapter);
  if (!pipeAdapter.ok) {
    return pipeAdapter;
  }
  const terminalTurn = optional(profile.terminalTurn, readTerminalTurn);
  if (!terminalTurn.ok) {
    return terminalTurn;
  }
  const pipeTurn = optional(profile.pipeTurn, readPipeTurn);
  if (!pipeTurn.ok) {
    return pipeTurn;
  }
  const pipeInbox = optional(profile.pipeInbox, readPipeInbox);
  if (!pipeInbox.ok) {
    return pipeInbox;
  }
  const pipeModelSwitch = optional(profile.pipeModelSwitch, readPipeModelSwitch);
  if (!pipeModelSwitch.ok) {
    return pipeModelSwitch;
  }
  const pipeModelSwitches = optional(profile.pipeModelSwitches, readPipeModelSwitches);
  if (!pipeModelSwitches.ok) {
    return pipeModelSwitches;
  }
  const pipeHarnessMap = optional(profile.pipeHarnessMap, readPipeHarnessMap);
  if (!pipeHarnessMap.ok) {
    return pipeHarnessMap;
  }
  const bypassArgs = optional(profile.bypassArgs, readBypassArgs);
  if (!bypassArgs.ok) {
    return bypassArgs;
  }
  return ok({
    pipeAdapter: pipeAdapter.value,
    terminalTurn: terminalTurn.value,
    pipeUsage,
    pipeTurn: pipeTurn.value,
    pipeInbox: pipeInbox.value,
    pipeModelSwitch: pipeModelSwitch.value,
    pipeModelSwitches: pipeModelSwitches.value,
    pipeHarnessMap: pipeHarnessMap.value,
    bypassArgs: bypassArgs.value,
  });
}

function slotValue(raw: string, values: PipeSlotValues): string {
  switch (raw) {
    case TEXT_SLOT:
      return values.text ?? raw;
    case UUID_SLOT:
      return values.uuid ?? raw;
    case REQUEST_SLOT:
      return values.request ?? raw;
    case TOOL_USE_SLOT:
      return values.toolUse ?? raw;
    default:
      return raw;
  }
}

function filled(raw: unknown, values: PipeSlotValues): unknown {
  if (typeof raw === "string") {
    return slotValue(raw, values);
  }
  if (Array.isArray(raw)) {
    return raw.map((member: unknown) => filled(member, values));
  }
  if (isFields(raw)) {
    return Object.fromEntries(Object.entries(raw).map(([key, member]) => [key, filled(member, values)]));
  }
  return raw;
}

/** One line for the program's input, without its newline: JSON escapes every newline the words hold. */
function pipeInboxLine(template: PipeLineTemplate, values: PipeSlotValues, isCorrelated?: boolean): string {
  if (isCorrelated === true) {
    return JSON.stringify(filled({ ...template, seatdInbox: true }, values));
  }
  return JSON.stringify(filled(template, values));
}

export type { PipeSection };
export { pipeInboxLine, readPipeInbox, readPipeSections };
