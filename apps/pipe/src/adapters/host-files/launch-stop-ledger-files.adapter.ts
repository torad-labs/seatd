import { mkdirSync, rmSync } from "node:fs";
import {
  PRIVATE_FOLDER,
  type RecordNames,
  readRecordInSync,
  recordNamesSync,
  TOKEN,
} from "./launch-carry-files.adapter.ts";
import { replacePrivateFileSync } from "./replace-file.adapter.ts";

/*
 * What a stop did to a launch, kept outside the launch's folder, in the recovery root the folder is under
 * (`seatd-pipe-stops`), by the launch's token alone: a folder restored whole from before a stop, at its own name or
 * any other, brings back its own records as they were, and says of a launch it signalled that nothing was ever done to
 * it. What is kept here is not restored with it, and is found by the launch's identity, not the folder's path, so the
 * two disagree, and that a stop's history was lost is told apart from no stop having been begun
 * (`acp-command-stop-markers.adapter.ts`). It holds one empty record for each launch a stop has begun on
 * (`signalled-<token>`) and for each launch that is nobody's (`disputed-<token>`). A launch's records go only with a
 * folder removed once every launch of it was verified ended (`forgetLaunchesSync`); any other removal leaves them, as
 * a launch of it may still run.
 */

type LedgerEntry = "signalled" | "disputed";

const LEDGER_NAME = /^(?<entry>signalled|disputed)-(?<token>[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/u;

/** The one place, beside every folder of the recovery root `dir` is under, where what its stops did is kept. */
function ledgerOf(dir: string): string {
  return `${dir.slice(0, dir.lastIndexOf("/"))}/seatd-pipe-stops`;
}

/** Records beside the folder that `entry` holds of the launch `token`, whole or not at all. */
function writeLedgerSync(dir: string, entry: LedgerEntry, token: string): void {
  if (!TOKEN.test(token)) {
    throw new Error("a stop's history names no launch");
  }
  mkdirSync(ledgerOf(dir), { recursive: true, mode: PRIVATE_FOLDER });
  replacePrivateFileSync(`${ledgerOf(dir)}/${entry}-${token}`, "");
}

/**
 * Whether the record beside the folder says `entry` of the launch `token`. A record or a place that is not a private
 * one of this user throws: what it says is not known, which is never the same as its saying nothing.
 */
function isInLedgerSync(dir: string, entry: LedgerEntry, token: string): boolean {
  if (!TOKEN.test(token)) {
    return false;
  }
  const read = readRecordInSync(ledgerOf(dir), `${entry}-${token}`);
  if (read.kind === "refused") {
    throw new Error(`a stop's history is not a record: ${read.why}`);
  }
  return read.kind === "record";
}

/** Takes back what the record beside the folder says of a launch whose stop's signal was verifiably never sent. */
function removeFromLedgerSync(dir: string, entry: LedgerEntry, token: string): void {
  if (TOKEN.test(token)) {
    rmSync(`${ledgerOf(dir)}/${entry}-${token}`, { force: true });
  }
}

/**
 * The launches the records beside the folder say are nobody's, by their tokens, as `listDisputedLaunchesSync`: those
 * of every folder of the root, since a token names one launch alone.
 */
function listLedgerDisputesSync(dir: string): RecordNames {
  const listed = recordNamesSync(ledgerOf(dir), {
    nameOf: (name: string): string | undefined => {
      if (LEDGER_NAME.test(name)) {
        return name;
      }
      return undefined;
    },
  });
  const names = listed.names.flatMap((name) => {
    const said = LEDGER_NAME.exec(name)?.groups;
    if (said?.entry === "disputed" && said.token !== undefined) {
      return [said.token];
    }
    return [];
  });
  return { names, isComplete: listed.isComplete };
}

/** Removes what was kept of the launches `tokens`, each verified ended, once the folder that held them has gone. */
function forgetLaunchesSync(dir: string, tokens: readonly string[]): void {
  for (const token of tokens) {
    removeFromLedgerSync(dir, "signalled", token);
    removeFromLedgerSync(dir, "disputed", token);
  }
}

export type { LedgerEntry };
export { forgetLaunchesSync, isInLedgerSync, listLedgerDisputesSync, removeFromLedgerSync, writeLedgerSync };
