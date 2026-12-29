import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import type { DatabaseState } from "./database-guard.policy.ts";

/*
 * The journal a build swap writes into the installed folder before its first rename and removes after its last step,
 * so a run that dies part way (killed, out of memory or space, the power gone) leaves a record the next `seatd upgrade`
 * reads to undo or finish it. Once every name is placed, the swap is finished. A swap cut off while placing its names
 * goes the way the database allows: back to the old build while that build can still open the database, as the services
 * still run it; forward to the new build once a daemon of the new build has moved the database past the old one (a
 * reboot or a service restart can start one from the half-placed folder); and nowhere, with the folder left as it is
 * and said, when neither build is known to open it or the database cannot be read.
 */

/** One of the folder's names as the swap found it: absent, a file, or a link and what it named. */
interface SwapName {
  readonly name: string;
  readonly was: "absent" | "file" | "link";
  readonly target?: string | undefined;
}

/**
 * What a swap put in place: the build's version, the archive platform it is of and the schema it opens where it says,
 * and what it replaced.
 */
interface Placed {
  readonly to: string;
  readonly platform: string | undefined;
  readonly opens: number | undefined;
  readonly replaced: readonly SwapName[];
}

/** Placing names (a death is undone) or keeping the replaced build (a death is finished). */
type SwapPhase = "placing" | "keeping";

/** What a swap is doing, enough for another run to undo or finish it. */
interface SwapJournal {
  readonly phase: SwapPhase;
  /** The swap's private folder, by its name inside the installed folder. */
  readonly staging: string;
  readonly action: "upgraded" | "rolledBack";
  readonly from: string;
  readonly to: string;
  /** The database schema each build is known to open; absent where that is not known. */
  readonly fromOpens?: number | undefined;
  readonly toOpens?: number | undefined;
  readonly names: readonly SwapName[];
}

/** Which way a cut-off swap is settled: back to the old build, on to the new one, or neither, and why not. */
type SwapDirection =
  | { readonly kind: "undo" }
  | { readonly kind: "finish" }
  | { readonly kind: "stay"; readonly reason: string };

const STAGING_NAME = /^\.seatd-upgrade-[A-Za-z0-9]+$/u;
const PLAIN_NAME = /^[^/\0]+$/u;
const PHASES: ReadonlyMap<string, SwapPhase> = new Map([
  ["placing", "placing"],
  ["keeping", "keeping"],
]);
const ACTIONS: ReadonlyMap<string, SwapJournal["action"]> = new Map([
  ["upgraded", "upgraded"],
  ["rolledBack", "rolledBack"],
]);
const WAS: ReadonlyMap<string, SwapName["was"]> = new Map([
  ["absent", "absent"],
  ["file", "file"],
  ["link", "link"],
]);

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A name of the folder a journal may touch: one entry of it, never `.`, `..` or a path. */
function isPlainName(value: unknown): value is string {
  return typeof value === "string" && PLAIN_NAME.test(value) && value !== "." && value !== "..";
}

function swapNameOf(value: unknown): SwapName | undefined {
  if (!(isRecord(value) && isPlainName(value.name)) || typeof value.was !== "string") {
    return undefined;
  }
  const was = WAS.get(value.was);
  if (was === undefined) {
    return undefined;
  }
  if (typeof value.target === "string") {
    return { name: value.name, was, target: value.target };
  }
  return { name: value.name, was };
}

/** A schema a journal names: a whole number, or absent. */
function opensOf(value: unknown): number | undefined | false {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }
  return false;
}

/**
 * Which way to settle a swap cut off at `phase`, given the database as it is now. A database is only ever moved forward,
 * so once a direction is open it stays open.
 */
function directionOf(journal: SwapJournal, database: DatabaseState): SwapDirection {
  if (journal.phase === "keeping") {
    return { kind: "finish" };
  }
  if (database.kind === "absent") {
    return { kind: "undo" };
  }
  if (database.kind === "unreadable") {
    return {
      kind: "stay",
      reason: `the database cannot be read (${database.reason}), so which of the two builds can open it is not known`,
    };
  }
  const { fromOpens, toOpens } = journal;
  if (fromOpens !== undefined && database.schema <= fromOpens) {
    return { kind: "undo" };
  }
  if (toOpens !== undefined && database.schema <= toOpens) {
    return { kind: "finish" };
  }
  return {
    kind: "stay",
    reason: `the database is at schema ${database.schema}, which neither seatd ${journal.from} nor seatd ${journal.to} is known to open`,
  };
}

/** What the next run does with a swap left at `placing`, in the words a person reads when this run cannot settle it. */
function nextRunText(journal: Omit<SwapJournal, "phase">): string {
  return `the next seatd upgrade puts seatd ${journal.from} back while the database is at a schema it opens, and otherwise finishes placing seatd ${journal.to}`;
}

function journalText(journal: SwapJournal): string {
  return `${JSON.stringify(journal)}\n`;
}

/** The journal `text` holds, or why it is not one this seatd wrote. */
function parseJournal(text: string): Result<SwapJournal, string> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error: unknown) {
    return err(`it is not JSON: ${String(error)}`);
  }
  if (!isRecord(value)) {
    return err("it is not a swap journal");
  }
  const phase = PHASES.get(String(value.phase));
  const action = ACTIONS.get(String(value.action));
  const { staging, from, to, names } = value;
  const fromOpens = opensOf(value.fromOpens);
  const toOpens = opensOf(value.toOpens);
  if (
    fromOpens === false ||
    toOpens === false ||
    phase === undefined ||
    action === undefined ||
    typeof staging !== "string" ||
    !STAGING_NAME.test(staging) ||
    typeof from !== "string" ||
    typeof to !== "string" ||
    !Array.isArray(names)
  ) {
    return err("it is not a swap journal");
  }
  const read = names.map(swapNameOf);
  const plain = read.filter((name) => name !== undefined);
  if (plain.length !== read.length) {
    return err("it names something that is not one of the folder's entries");
  }
  return ok({ phase, staging, action, from, to, fromOpens, toOpens, names: plain });
}

export type { Placed, SwapDirection, SwapJournal, SwapName, SwapPhase };
export { directionOf, journalText, nextRunText, parseJournal };
