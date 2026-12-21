import {
  listDisputedLaunchesSync,
  writeDisputedLaunchSync,
} from "../adapters/host-files/launch-carry-files.adapter.ts";
import {
  listLedgerDisputesSync,
  writeLedgerSync,
} from "../adapters/host-files/launch-stop-ledger-files.adapter.ts";
import { type KeptFolder, markUnproven, type Runtime } from "./acp-carried-folders.adapter.ts";
import { describeError } from "./acp-error.policy.ts";

/*
 * What a kept folder records of the launches that are nobody's (`acp-carried-claims.adapter.ts`).
 *
 * That a launch is nobody's is a fact about the launch, and is recorded as one: a single record under the launch's
 * token (`disputed/<token>`), put in place whole, which every row that lays claim to the launch is held to by every
 * translator that reads the folder after. Nothing removes it but the removal of the folder. No row's record is
 * rewritten for it: each row goes on saying what it claims, so the dispute can be read again from the rows
 * themselves, and what records it is one write that is either there or not. There is no state between, in which one
 * row has been told and another has not, for a translator that ends part-way to leave behind, and no earlier state
 * of a row's record that could undo it. The record holds when a row that made the dispute is no longer there to make
 * it; the rows hold when the record is not. It is recorded beside the folder too (`writeLedgerSync`), where nothing
 * that restores the folder from before the dispute reaches: a dispute whose record and claiming rows were lost with
 * such a restore is still known.
 *
 * A connection still open records it the same way (`refuseOpenLaunch`). There the launch was an invocation's own,
 * its rows recorded as bound to it, until what was recorded under its names could no longer be one launch of it
 * alone (`acp-task-launch.service.ts`). Those rows are recorded again, one after another, as bound to none; the one
 * record of the launch is put in place before the first of them, so a translator that ends among them leaves no row
 * through which the launch is reached.
 */

/**
 * The launches the folder records as nobody's, in it or beside it, each of which is nobody's here from now on: what
 * an earlier translator, or this one, found disputed. What is recorded only ever adds to what is known. A folder whose
 * records of it could not all be listed may record any launch of it so: it is unproven from then on. Returned are
 * those recorded in both places; one that a place lost is recorded there again when its rows are read
 * (`refuseLaunch`).
 */
function recalledIn(runtime: Runtime, kept: KeptFolder): ReadonlySet<string> {
  let names: readonly string[] = [];
  let both: readonly string[] = [];
  let isWhole = false;
  try {
    const listed = listDisputedLaunchesSync(kept.dir);
    const ledger = listLedgerDisputesSync(kept.dir);
    const beside = new Set(ledger.names);
    names = [...new Set([...listed.names, ...beside])];
    both = listed.names.filter((token) => beside.has(token));
    isWhole = listed.isComplete && ledger.isComplete;
  } catch (error: unknown) {
    runtime.options.log(
      `seatd-pipe: a carried folder's refusals could not be read (${describeError(error)})`,
    );
  }
  if (!isWhole) {
    markUnproven(runtime, kept, "the launches it records as nobody's could not all be listed");
  }
  for (const token of names) {
    kept.disputed.add(token);
  }
  return new Set(both);
}

/**
 * Makes a launch nobody's: here at once, whether or not it can be written (`KeptFolder.disputed`), and for every
 * later translator by the one record of it, written whole where the folder is this translator's to write to and is
 * known whole. A folder that is unproven is left as it is. No row's record is touched.
 */
function refuseLaunch(
  runtime: Runtime,
  kept: KeptFolder,
  refused: { readonly token: string; readonly recorded: ReadonlySet<string> },
): void {
  const { token, recorded } = refused;
  kept.disputed.add(token);
  if (recorded.has(token) || kept.isUnproven || !runtime.leases.has(kept.dir)) {
    return;
  }
  try {
    // Beside the folder first: a translator that ends between the two leaves the record a restore cannot take back.
    writeLedgerSync(kept.dir, "disputed", token);
    writeDisputedLaunchSync(kept.dir, token);
  } catch (error: unknown) {
    runtime.options.log(
      `seatd-pipe: a carried launch's refusal could not be recorded (${describeError(error)})`,
    );
  }
}

/**
 * A launch of the open connection whose folder is `dir` was found to be nobody's on that connection: it is recorded
 * so, by the one record of it, where the folder is held under its lease. A folder that is not held goes whole with
 * its connection, and records nothing a later translator reads.
 */
function refuseOpenLaunch(runtime: Runtime, dir: string, token: string): void {
  if (!runtime.leases.has(dir)) {
    return;
  }
  try {
    // Beside the folder first: a translator that ends between the two leaves the record a restore cannot take back.
    writeLedgerSync(dir, "disputed", token);
    writeDisputedLaunchSync(dir, token);
  } catch (error: unknown) {
    runtime.options.log(`seatd-pipe: a launch's refusal could not be recorded (${describeError(error)})`);
  }
}

export { recalledIn, refuseLaunch, refuseOpenLaunch };
