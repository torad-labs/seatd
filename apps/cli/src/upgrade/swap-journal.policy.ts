import { err, ok, type Result } from "@seatd/protocol/protocol-result";

/*
 * The journal a build swap writes into the installed folder before its first rename and removes after its last step,
 * so a run that dies part way (killed, out of memory or space, the power gone) leaves a record the next `seatd upgrade`
 * reads to undo or finish it. While the names are being placed, a death is undone: the old build was proven to run
 * and the services still run it. Once every name is placed, it is finished: only the kept build's move is left.
 */

/** One of the folder's names as the swap found it: absent, a file, or a link and what it named. */
interface SwapName {
  readonly name: string;
  readonly was: "absent" | "file" | "link";
  readonly target?: string | undefined;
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
  readonly names: readonly SwapName[];
}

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
  if (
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
  return ok({ phase, staging, action, from, to, names: plain });
}

export type { SwapJournal, SwapName, SwapPhase };
export { journalText, parseJournal };
