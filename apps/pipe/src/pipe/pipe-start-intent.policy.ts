import { isHostSession } from "@seatd/protocol/host-session";
import { isSameModel, parsedObject, trimmed } from "./pipe-start-model.policy.ts";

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
/**
 * How long an intent and a claim are kept. A proposal card lasts seven days, and Desktop may hold a start it was
 * asked for at once, so both are kept a day longer than a card: one that expired sooner would leave its session
 * on another model with nothing said.
 */
const RECORD_TTL_MS = 691_200_000;
const TRAILING_SLASHES = /\/+$/u;
const RECORDS_FOLDER = "seatd-pipe/starts";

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
  /** The model its program started on, and the effort it started at. */
  readonly runsOn: string | undefined;
  readonly runsAt: string | undefined;
  /** The model and effort the launcher put in place of Desktop's; neither when Desktop's own were left. */
  readonly setModel: string | undefined;
  readonly setEffort: string | undefined;
  /** What Desktop started it on, where the launcher put another model in its place. */
  readonly insteadOf: string | undefined;
  /** Whether the caller's intent let the launcher put its model and effort in place. */
  readonly canApply: boolean;
  /** The model and effort the intent asked for. */
  readonly askedModel: string | undefined;
  readonly askedEffort: string | undefined;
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

/** Whether `name` is an intent `asker` left. */
function isIntentBy(name: string, asker: string): boolean {
  return name.startsWith(`${INTENT_PREFIX}${asker}.`) && name.endsWith(RECORD_SUFFIX);
}

/** Whether `name` is a claim on an intent of `asker`'s. */
function isClaimFor(name: string, asker: string): boolean {
  return name.startsWith(`${CLAIM_PREFIX}${asker}.`) && name.endsWith(RECORD_SUFFIX);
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
    runsAt: trimmed(record, "runsAt"),
    setModel: trimmed(record, "setModel"),
    setEffort: trimmed(record, "setEffort"),
    insteadOf: trimmed(record, "insteadOf"),
    canApply: record?.canApply === true,
    askedModel: trimmed(record, "askedModel"),
    askedEffort: trimmed(record, "askedEffort"),
    expiresAtMs,
  };
}

/** Where the launchers of one user keep their start records, under the user's state folder; none without a home. */
function startRecordsDirOf(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const stateHome = env.XDG_STATE_HOME?.trim() ?? "";
  const home = env.HOME?.trim() ?? "";
  if (stateHome.startsWith("/")) {
    return `${stateHome.replace(TRAILING_SLASHES, "")}/${RECORDS_FOLDER}`;
  }
  if (home.startsWith("/")) {
    return `${home.replace(TRAILING_SLASHES, "")}/.local/state/${RECORDS_FOLDER}`;
  }
  return undefined;
}

/** What a call asked for, as a note names it: `"model" at high effort`, either part alone, or neither. */
function askedWordsOf(asked: {
  readonly model: string | undefined;
  readonly effort: string | undefined;
}): string {
  const parts: string[] = [];
  if (asked.model !== undefined) {
    parts.push(`"${asked.model}"`);
  }
  if (asked.effort !== undefined) {
    parts.push(`${asked.effort} effort`);
  }
  return parts.join(" at ");
}

/**
 * What the caller's program is told with Desktop's answer to its start: what the new session started on, or plainly
 * why it is not on what was asked. `claim` is what the new session's launcher left, none when it has not started
 * here; `unrecorded` is why Desktop's record of the session could not be brought to the model, when it could not.
 */
function startNoteOf(
  asked: { readonly model: string | undefined; readonly effort: string | undefined },
  outcome: { readonly claim: StartClaim | undefined; readonly unrecorded?: string | undefined },
): string {
  const { claim, unrecorded } = outcome;
  const words = askedWordsOf(asked);
  if (claim === undefined) {
    return `[seatd-pipe: the new session's launcher has not started on this machine yet, so it is not confirmed on ${words}. It takes that when it starts here; get_session shows what it runs on.]`;
  }
  const isOnModel = asked.model === undefined || isSameModel(claim.runsOn, asked.model);
  const isAtEffort = asked.effort === undefined || claim.runsAt === asked.effort;
  if (!(claim.canApply || (isOnModel && isAtEffort))) {
    return `[seatd-pipe: the new session was left on what Desktop chose (${askedWordsOf({ model: claim.runsOn, effort: claim.runsAt })}), not ${words}: this session is not in bypass permissions mode, where the app asks the user before one session changes another's model or effort. Changing its model now would stop its first turn.]`;
  }
  if (!isOnModel) {
    return `[seatd-pipe: the new session runs on "${claim.runsOn ?? "Desktop's default"}", not "${asked.model ?? ""}": another model was picked for it when it started.]`;
  }
  let recorded = "";
  if (unrecorded !== undefined) {
    recorded = ` Desktop's own record of it was not updated (${unrecorded}), so get_session may name another.`;
  }
  if (!isAtEffort) {
    const model = askedWordsOf({ model: claim.runsOn, effort: undefined });
    return `[seatd-pipe: the new session started on ${model} before its first turn, at ${claim.runsAt ?? "Desktop's default"} effort, not ${asked.effort ?? ""}: that is the most Desktop allows the model, or what was picked for it when it started.${recorded}]`;
  }
  return `[seatd-pipe: the new session started on ${words} before its first turn, as asked.${recorded}]`;
}

export type { KeptIntent, StartClaim, StartIntent };
export {
  claimNameOf,
  claimOf,
  intentNameOf,
  intentOf,
  isClaimFor,
  isIntentBy,
  isIntentName,
  RECORD_TTL_MS,
  startNoteOf,
  startRecordsDirOf,
};
