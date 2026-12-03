import { isHostSession } from "@seatd/protocol/host-session";
import { modelOfArgs, withModel } from "./pipe-model-switch.policy.ts";
import {
  effortFor,
  effortOfArgs,
  isSameModel,
  parsedObject,
  pickerFormOf,
  pickerModelsOf,
  resolveModel,
  trimmed,
  withEffort,
} from "./pipe-start-model.policy.ts";

/*
 * What the launcher of a session that calls `start_session` leaves for the launcher of the session it starts
 * (32-pipe-seats.md section 2.1). Claude Desktop starts the new session on the caller's model whenever its own rule
 * does not rank the one asked for, so the caller's launcher writes the model and effort asked, an intent, before the
 * call reaches Desktop, and the new session's launcher, which Desktop starts under the title the call gave, takes
 * the intent and starts its program on that model before its first turn. It leaves a claim saying what it started
 * on, which the caller's launcher reads to tell its program and to have Desktop record the model.
 */

const INTENT_PREFIX = "i.";
const CLAIM_PREFIX = "c.";
const RECORD_SUFFIX = ".json";
/** How long a start that Desktop was asked for at once may take to launch. */
const DIRECT_TTL_MS = 900_000;
/** A proposal card lasts seven days; its intent a day more. */
const CARD_TTL_MS = 691_200_000;
/** A claim is kept until its caller reads it, and no longer than a card could have waited. */
const CLAIM_TTL_MS = CARD_TTL_MS;
const RECORDS_FOLDER = "seatd-pipe/starts";
const NOTES_FOLDER = "/side-session-notes/";
const ADD_DIR_FLAG = "--add-dir";
const RESUME_FLAG = "--resume";
/** A title this long is one title even where Desktop cut one of its two copies short. */
const CUT_TITLE_LENGTH = 24;

/** What a caller's launcher asks of the launcher of the session `title` names. */
interface StartIntent {
  readonly asker: string;
  /** The caller and the sessions whose notes folder it was given: one of them is named to every session it starts. */
  readonly family: readonly string[];
  /** The model the caller runs on, which Desktop gives the new session when it drops the one asked for. */
  readonly askerModel: string | undefined;
  /** The effort the caller runs at, which Desktop gives the new session when it drops or lowers the one asked for. */
  readonly askerEffort: string | undefined;
  /**
   * Whether the new session's launcher may put the model and effort in place itself: only where Desktop would change
   * them at this caller's word without asking the user, which is bypass permissions mode.
   */
  readonly canApply: boolean;
  readonly title: string;
  readonly model: string | undefined;
  readonly effort: string | undefined;
  /** The proposal card the session starts from, once Desktop has named it. */
  readonly taskId: string | undefined;
  readonly madeAtMs: number;
  readonly expiresAtMs: number;
}

/** What a new session's launcher did with an intent. */
interface StartClaim {
  readonly asker: string;
  readonly child: string;
  /** The model its program started on. */
  readonly runsOn: string | undefined;
  /** The model and effort the launcher put in place of Desktop's; neither when Desktop's own were left. */
  readonly setModel: string | undefined;
  readonly setEffort: string | undefined;
  /** What Desktop started it on, where the launcher put another model in its place. */
  readonly insteadOf: string | undefined;
  /** Whether the caller's intent let the launcher put its model and effort in place. */
  readonly canApply: boolean;
  readonly expiresAtMs: number;
}

interface KeptIntent {
  readonly name: string;
  readonly intent: StartIntent;
}

function intentNameOf(asker: string, id: string): string {
  return `${INTENT_PREFIX}${asker}.${id}${RECORD_SUFFIX}`;
}

function claimNameOf(asker: string, child: string): string {
  return `${CLAIM_PREFIX}${asker}.${child}${RECORD_SUFFIX}`;
}

function isIntentName(name: string): boolean {
  return name.startsWith(INTENT_PREFIX) && name.endsWith(RECORD_SUFFIX);
}

/** Whether `name` is a claim on an intent of `asker`'s. */
function isClaimFor(name: string, asker: string): boolean {
  return name.startsWith(`${CLAIM_PREFIX}${asker}.`) && name.endsWith(RECORD_SUFFIX);
}

/** How long an intent is kept: a card's life for a proposal, minutes for a start asked for at once. */
function intentTtlMs(isCard: boolean): number {
  const lifetimes: readonly number[] = [DIRECT_TTL_MS, CARD_TTL_MS];
  return lifetimes[Number(isCard)] ?? DIRECT_TTL_MS;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  return undefined;
}

/** The intent a record's text holds; nothing for text that is not one whole intent. */
function intentOf(text: string): StartIntent | undefined {
  const record = parsedObject(text);
  const asker = trimmed(record, "asker");
  const title = trimmed(record, "title");
  const madeAtMs = finiteNumber(record?.madeAtMs);
  const expiresAtMs = finiteNumber(record?.expiresAtMs);
  if (
    asker === undefined ||
    !isHostSession(asker) ||
    title === undefined ||
    madeAtMs === undefined ||
    expiresAtMs === undefined
  ) {
    return undefined;
  }
  const family = [record?.family].flat().filter((member): member is string => typeof member === "string");
  return {
    asker,
    family: [asker, ...family.filter((member) => isHostSession(member))],
    askerModel: trimmed(record, "askerModel"),
    askerEffort: trimmed(record, "askerEffort"),
    canApply: record?.canApply === true,
    title,
    model: trimmed(record, "model"),
    effort: trimmed(record, "effort"),
    taskId: trimmed(record, "taskId"),
    madeAtMs,
    expiresAtMs,
  };
}

/** The claim a record's text holds; nothing for text that is not one whole claim. */
function claimOf(text: string): StartClaim | undefined {
  const record = parsedObject(text);
  const asker = trimmed(record, "asker");
  const child = trimmed(record, "child");
  const expiresAtMs = finiteNumber(record?.expiresAtMs);
  if (
    asker === undefined ||
    child === undefined ||
    expiresAtMs === undefined ||
    !isHostSession(asker) ||
    !isHostSession(child)
  ) {
    return undefined;
  }
  return {
    asker,
    child,
    runsOn: trimmed(record, "runsOn"),
    setModel: trimmed(record, "setModel"),
    setEffort: trimmed(record, "setEffort"),
    insteadOf: trimmed(record, "insteadOf"),
    canApply: record?.canApply === true,
    expiresAtMs,
  };
}

/** Where the launchers of one user keep their start records, under the user's state folder; none without a home. */
function startRecordsDirOf(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const stateHome = env.XDG_STATE_HOME?.trim() ?? "";
  const home = env.HOME?.trim() ?? "";
  if (stateHome.startsWith("/")) {
    return `${stateHome.replace(/\/+$/u, "")}/${RECORDS_FOLDER}`;
  }
  if (home.startsWith("/")) {
    return `${home.replace(/\/+$/u, "")}/.local/state/${RECORDS_FOLDER}`;
  }
  return undefined;
}

export type { KeptIntent, StartClaim, StartIntent };
export {
  CLAIM_TTL_MS,
  claimNameOf,
  claimOf,
  intentFor,
  intentNameOf,
  intentOf,
  intentTtlMs,
  isClaimFor,
  isFirstLaunch,
  isIntentName,
  isSameTitle,
  launchWith,
  notesSessionsOf,
  startRecordsDirOf,
};
