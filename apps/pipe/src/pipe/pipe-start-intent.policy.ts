import { isHostSession } from "@seatd/protocol/host-session";
import { parsedObject, trimmed } from "./pipe-start-model.policy.ts";

/*
 * What the launcher of a session that calls `start_session` leaves for the launcher of the session it starts
 * (docs/architecture.md section 2.1). Claude Desktop starts the new session on the caller's model whenever its own rule
 * does not rank the one asked for, so the caller's launcher writes what was asked and the new session's launcher
 * starts its program by it, before its first turn.
 *
 * Desktop's answer to a start names the new session, and every launcher knows the session it runs: so what a call
 * asked is addressed to that session and taken by no other, whatever its title and however many start at once. The
 * new session's launcher may start a moment before the answer has passed the caller's, so the caller leaves a
 * notice before Desktop reads the call, and a new session of its family waits a short while for what is addressed
 * to it. A proposal card starts later, at a click that names no call: what a card asked is kept under the card
 * until the card goes, beside the model its proposer runs on, which is what Desktop starts the card's session on
 * when it drops the one asked. The new session's launcher leaves a claim saying what it started on, which the caller's
 * launcher reads to tell its program and to have Desktop record the model, and a mark that its first launch is
 * over: only a session's first launch starts on what was left for it. What reaches its launcher after that program
 * started is put in place through Desktop once the first turn is over (`pipe-start-late.service.ts`).
 */

const RECORD_SUFFIX = ".json";
/** Each record's kind, by what its name opens with. */
const PREFIXES = {
  notice: "n.",
  addressed: "a.",
  card: "k.",
  claim: "c.",
  started: "s.",
  self: "m.",
} as const;
const KINDS = ["notice", "addressed", "card", "claim", "started", "self"] as const;
type RecordKind = keyof typeof PREFIXES;
/**
 * How long a notice stands for a call Desktop has not answered. The caller removes it with the answer, so this
 * bounds only what a launcher that died mid-call leaves behind.
 */
const NOTICE_TTL_MS = 600_000;
const DAY_MS = 86_400_000;
/** How long what is addressed to one session waits for it: only the launcher that makes that session's first launch takes it. */
const ADDRESSED_TTL_MS: number = DAY_MS;
/** How long a claim waits for the caller's launcher to read it. */
const CLAIM_TTL_MS: number = DAY_MS;
/**
 * How long the mark of a session's first launch stands: longer than anything addressed to it, so a later launch of
 * the session never takes what its first launch started without.
 */
const STARTED_TTL_MS: number = DAY_MS + DAY_MS;
/** How long Desktop keeps a proposal card when its answer does not say. */
const CARD_DAYS = 7;
/** How long a session's word on its own model stands: as long as a card it proposed can wait, and a day. */
const SELF_TTL_MS: number = (CARD_DAYS + 1) * DAY_MS;
const CARD_EXPIRY = /\bexpires in (?<days>\d+) days?\b/u;
const TRAILING_SLASHES = /\/+$/u;
const RECORDS_FOLDER = "seatd-pipe/starts";

/** What a caller's launcher leaves about one `start_session` call. */
interface StartIntent {
  readonly asker: string;
  /** The caller and the sessions whose notes folder it was given: one of them is named to every session it starts. */
  readonly family: readonly string[];
  /** The model and effort the caller ran at, which Desktop gives a session when it drops what was asked. */
  readonly askerModel: string | undefined;
  readonly askerEffort: string | undefined;
  /**
   * Whether the new session's launcher may put the model and effort in place itself: only where Desktop would change
   * them at this caller's word without asking the user, which is bypass permissions mode.
   */
  readonly canApply: boolean;
  /** The title the call gave, which Desktop names the new session's process by. */
  readonly title: string | undefined;
  readonly model: string | undefined;
  readonly effort: string | undefined;
  /**
   * Whether the session starts from a proposal card, where a person may have picked its model: then only Desktop's
   * own fallback, the caller's model, is replaced.
   */
  readonly isFromCard: boolean;
  readonly madeAtMs: number;
  readonly expiresAtMs: number;
}

/** What a new session's launcher did with what was left for it. */
interface StartClaim {
  readonly asker: string;
  readonly child: string;
  /** The model its program started on, its context-window tag if any, and the effort it started at. */
  readonly runsOn: string | undefined;
  readonly runsWindow?: string | undefined;
  readonly runsAt: string | undefined;
  /** The model and effort the launcher put in place of Desktop's; neither when Desktop's own were left. */
  readonly setModel: string | undefined;
  readonly setEffort: string | undefined;
  /** What Desktop started it on, where the launcher put another model in its place. */
  readonly insteadOf: string | undefined;
  /** Whether the caller let the launcher put its model and effort in place. */
  readonly canApply: boolean;
  /** The model and effort that were asked. */
  readonly askedModel: string | undefined;
  readonly askedEffort: string | undefined;
  readonly expiresAtMs: number;
}

interface KeptIntent {
  readonly name: string;
  readonly kind: "notice" | "addressed" | "card";
  readonly intent: StartIntent;
}

/**
 * The name a record of `kind` is kept under: a notice by an id of its own, what is addressed and a claim by the
 * session it is for, a card by the card's id.
 */
function recordNameOf(kind: RecordKind, asker: string, id: string): string {
  return `${PREFIXES[kind]}${asker}.${id}${RECORD_SUFFIX}`;
}

/** The kind of record `name` is; nothing for any other name. */
function kindOf(name: string): RecordKind | undefined {
  if (!name.endsWith(RECORD_SUFFIX)) {
    return undefined;
  }
  for (const kind of KINDS) {
    if (name.startsWith(PREFIXES[kind])) {
      return kind;
    }
  }
  return undefined;
}

/** Whether `name` is a record of `kind` that `asker`'s launcher left, or, for a claim, that is left for it. */
function isRecordOf(name: string, kind: RecordKind, asker: string): boolean {
  return name.startsWith(`${PREFIXES[kind]}${asker}.`) && name.endsWith(RECORD_SUFFIX);
}

/** Whether `name` is a record of `kind` kept for the session `child`: what is addressed to it, or its claim. */
function isRecordFor(name: string, kind: "addressed" | "claim", child: string): boolean {
  return name.startsWith(PREFIXES[kind]) && name.endsWith(`.${child}${RECORD_SUFFIX}`);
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
  const madeAtMs = finiteNumber(record?.madeAtMs);
  const expiresAtMs = finiteNumber(record?.expiresAtMs);
  if (asker === undefined || !isHostSession(asker) || madeAtMs === undefined || expiresAtMs === undefined) {
    return undefined;
  }
  const family = [record?.family].flat().filter((member): member is string => typeof member === "string");
  return {
    asker,
    family: [asker, ...family.filter((member) => isHostSession(member) && member !== asker)],
    askerModel: trimmed(record, "askerModel"),
    askerEffort: trimmed(record, "askerEffort"),
    canApply: record?.canApply === true,
    title: trimmed(record, "title"),
    model: trimmed(record, "model"),
    effort: trimmed(record, "effort"),
    isFromCard: record?.isFromCard === true,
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
  const runsWindow = trimmed(record, "runsWindow");
  const claim: StartClaim = {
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
  if (runsWindow !== undefined) {
    return { ...claim, runsWindow };
  }
  return claim;
}

/** When a record's text says it stops counting; nothing for text that does not say. */
function expiryOf(text: string): number | undefined {
  return finiteNumber(parsedObject(text)?.expiresAtMs);
}

/** How long the card Desktop's answer `text` proposed lasts: what the answer says, else Desktop's seven days. */
function cardLifeMsOf(text: string): number {
  const days = Number(CARD_EXPIRY.exec(text)?.groups?.days ?? CARD_DAYS);
  if (Number.isSafeInteger(days) && days > 0) {
    return days * DAY_MS;
  }
  return CARD_DAYS * DAY_MS;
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

export type { KeptIntent, RecordKind, StartClaim, StartIntent };
export {
  ADDRESSED_TTL_MS,
  CLAIM_TTL_MS,
  cardLifeMsOf,
  claimOf,
  expiryOf,
  intentOf,
  isRecordFor,
  isRecordOf,
  kindOf,
  NOTICE_TTL_MS,
  recordNameOf,
  SELF_TTL_MS,
  STARTED_TTL_MS,
  startRecordsDirOf,
};
