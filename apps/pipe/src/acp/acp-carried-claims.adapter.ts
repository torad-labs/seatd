import { listRowIdsSync, writeRowSync } from "../adapters/host-files/launch-carry-files.adapter.ts";
import { readLaunchTokenSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { type KeptFolder, markUnproven, type Runtime } from "./acp-carried-folders.adapter.ts";
import { DOUBT_WORDS, doubtOf, ownerIn, rowIn, rowOfRead } from "./acp-carried-reads.adapter.ts";
import { type CarriedRowRecord, rowTextOf } from "./acp-carried-records.policy.ts";
import { eachBatch } from "./acp-carried-turns.adapter.ts";
import { describeError } from "./acp-error.policy.ts";
import { launchNameOfTask } from "./acp-launch-witness.policy.ts";

/*
 * Which launch each row of a kept folder is of (`acp-carried-launches.policy.ts`). A command is reached through a
 * launch, and a launch is one invocation's: a name is only a hint of which. A row lays claim to a launch by the token
 * its own connection bound it to, or, while it was bound to none, by the one launch recorded under the name `agy`
 * gave its invocation. Rows of one name are one invocation's. A launch that rows of two names lay claim to is
 * nobody's, whichever of those rows was bound and whichever is asked about first: nothing is stopped or watched
 * through it, and it stays nobody's for as long as this translator runs, though one of the rows has since ended or
 * the refusal could not be written.
 *
 * So no row is given a launch before every row the translator retains for the folder was asked what it claims. A row
 * bound to a launch is never looked up by its name again: its token is its claim. The claims of a folder are read
 * once for all the rows asked about in one reading of the folders (`claimsInTurns`), a bounded batch at a time, and
 * read again, whole and in one turn, by a Stop in the turn that dispatches it (`claimsNow`).
 *
 * Reading the claims also holds the folder to what the translator knows it to record. A record that is gone though
 * nobody ended its row, one that cannot be read, one that is not what was recorded and one nobody here recorded each
 * make the folder unproven (`markUnproven`), and nothing is then written to it: what is not known is left as it is.
 * So does an owner record that no longer reads as the one the folder was kept by: what a launch of the folder is
 * verified against is where the folder says it was recorded.
 */

/** What the rows retained for one folder claim of its launches, as it was read. */
interface Claims {
  /** False when a claim could not be read, or the folder is unproven: no launch of it can then be told to be one row's. */
  readonly isComplete: boolean;
}

/** One row's claim: the row, and the launch it lays claim to by its token, when it lays claim to one. */
interface Claim {
  readonly row: CarriedRowRecord;
  readonly token: string | undefined;
}

/** What is gathered of a folder's claims while its rows are read. */
interface Tally {
  readonly claims: Claim[];
  isRead: boolean;
}

/** The token of the one launch the folder's witness recorded under a name `agy` gave. */
function namedTokenIn(dir: string, given: string): string | "ambiguous" | undefined {
  const name = launchNameOfTask(given);
  if (name === undefined) {
    return undefined;
  }
  return readLaunchTokenSync(dir, name);
}

/** The launch a row lays claim to: the one it was bound to, or the one recorded under its name while it is pending. */
function claimedTokenIn(dir: string, row: CarriedRowRecord): string | undefined {
  if (row.launch === "conflict" || row.launch === "unnamed") {
    return undefined;
  }
  const token = row.launch ?? namedTokenIn(dir, row.launchName);
  if (token === "ambiguous") {
    return undefined;
  }
  return token;
}

/** Adds what a retained row claims, as the row was last known. A claim that could not be read leaves the tally unread. */
function tallyClaim(
  runtime: Runtime,
  tally: Tally,
  claimed: { readonly dir: string; readonly row: CarriedRowRecord },
): void {
  try {
    tally.claims.push({ row: claimed.row, token: claimedTokenIn(claimed.dir, claimed.row) });
  } catch (error: unknown) {
    tally.isRead = false;
    runtime.options.log(`seatd-pipe: a carried launch could not be read (${describeError(error)})`);
  }
}

/**
 * Holds one row of the folder to what the translator knows of it, and adds its claim. The record is read now: only a
 * record that is there and is what the translator recorded leaves the folder as it was.
 */
function tallyRow(runtime: Runtime, kept: KeptFolder, tally: Tally, rowId: string): void {
  const member = kept.members.get(rowId);
  const read = rowIn(kept, rowId);
  const doubt = doubtOf(member, read);
  if (doubt !== undefined) {
    markUnproven(runtime, kept, DOUBT_WORDS[doubt]);
  }
  for (const row of [member, rowOfRead(read)]) {
    if (row !== undefined) {
      tallyClaim(runtime, tally, { dir: kept.dir, row });
    }
  }
}

/**
 * Records, where it can be written, that the row is of no launch that can be told. It is written so that the refusal
 * holds for a later translator too, whichever of the rows is still recorded then; here it holds whether or not it
 * could be written (`KeptFolder.disputed`).
 */
function refuseRow(runtime: Runtime, kept: KeptFolder, row: CarriedRowRecord): void {
  if (kept.isUnproven || kept.members.get(row.rowId) === undefined || row.launch === "conflict") {
    return;
  }
  const refused: CarriedRowRecord = { ...row, launch: "conflict" };
  try {
    writeRowSync(kept.dir, row.rowId, rowTextOf(refused));
    kept.members.set(row.rowId, refused);
  } catch (error: unknown) {
    runtime.options.log(
      `seatd-pipe: a carried row's refusal could not be recorded (${describeError(error)})`,
    );
  }
}

/**
 * Settles what was tallied: a launch that rows of more than one name lay claim to is nobody's from now on, and each
 * row that claims it is recorded as refused. The rows lost with the folder's connection lay their claims too: nothing
 * records them, and what they were shown as is still a claim.
 */
function settled(runtime: Runtime, kept: KeptFolder, tally: Tally): Claims {
  for (const lost of runtime.lost.values()) {
    if (lost.dir === kept.dir) {
      tallyClaim(runtime, tally, { dir: kept.dir, row: lost.row });
    }
  }
  const names = new Map<string, Set<string>>();
  for (const claim of tally.claims) {
    if (claim.token !== undefined) {
      const claimants = names.get(claim.token) ?? new Set<string>();
      names.set(claim.token, claimants);
      claimants.add(claim.row.launchName);
    }
  }
  for (const [token, claimants] of names) {
    if (claimants.size > 1) {
      kept.disputed.add(token);
    }
  }
  for (const claim of tally.claims) {
    if (claim.token !== undefined && kept.disputed.has(claim.token)) {
      refuseRow(runtime, kept, claim.row);
    }
  }
  return { isComplete: tally.isRead && !kept.isUnproven };
}

/** Whether the folder's owner record still reads as the one it was kept by: the same connection's, recorded where it was. */
function isOwnerProven(runtime: Runtime, kept: KeptFolder): boolean {
  const read = ownerIn(kept.dir, runtime.options);
  return (
    read.kind === "owner" &&
    read.owner.generation === kept.generation &&
    read.owner.origin.pidDomain === kept.origin.pidDomain &&
    read.owner.origin.bootId === kept.origin.bootId
  );
}

/** Every row to ask of a folder: the ones the translator knows it to record, and whatever it holds under a row's name. */
function rowIdsOf(runtime: Runtime, kept: KeptFolder): readonly string[] {
  if (!isOwnerProven(runtime, kept)) {
    markUnproven(runtime, kept, "its owner record does not read as the one it was kept by");
  }
  const listed = listRowIdsSync(kept.dir);
  if (!listed.isComplete) {
    markUnproven(runtime, kept, "its rows could not all be listed");
  }
  return [...new Set([...kept.members.keys(), ...listed.names])];
}

/** The claims of a folder, read whole in one turn: for a caller that acts on them before anything else happens. */
function claimsNow(runtime: Runtime, kept: KeptFolder): Claims {
  if (kept.isUnproven) {
    return { isComplete: false };
  }
  const tally: Tally = { claims: [], isRead: true };
  for (const rowId of rowIdsOf(runtime, kept)) {
    tallyRow(runtime, kept, tally, rowId);
  }
  return settled(runtime, kept, tally);
}

/** The claims of a folder, read a bounded batch of rows at a time with the event loop turning between batches. */
async function claimsInTurns(runtime: Runtime, kept: KeptFolder): Promise<Claims> {
  if (kept.isUnproven) {
    return { isComplete: false };
  }
  const tally: Tally = { claims: [], isRead: true };
  await eachBatch(rowIdsOf(runtime, kept), (rowIds): boolean => {
    for (const rowId of rowIds) {
      tallyRow(runtime, kept, tally, rowId);
    }
    return !kept.isUnproven;
  });
  return settled(runtime, kept, tally);
}

/**
 * The launch a row is of, by its token, among the claims read of its folder. A row whose invocation was bound to a
 * launch on its own connection names that launch, and its name is not looked up. A row recorded as bound to none,
 * under a name that is its invocation's alone, is of the one launch recorded under that name; a row recorded as having
 * no such name is of no launch that can be told. A launch that rows of two names claim is nobody's, and so is every
 * launch of a folder whose claims could not all be read.
 */
function launchTokenOf(
  kept: KeptFolder,
  claims: Claims,
  row: CarriedRowRecord,
): string | "ambiguous" | undefined {
  if (row.launch === "conflict") {
    return "ambiguous";
  }
  if (row.launch === "unnamed") {
    return undefined;
  }
  const token = row.launch ?? namedTokenIn(kept.dir, row.launchName);
  if (token === undefined || token === "ambiguous") {
    return token;
  }
  if (kept.disputed.has(token) || !claims.isComplete) {
    return "ambiguous";
  }
  return token;
}

/**
 * Whether a row is of a launch already known to be nobody's: by what its own record says, or by what this translator
 * has seen claimed of the launch it names. A row whose claim cannot be read is taken for one.
 */
function isRefused(runtime: Runtime, kept: KeptFolder, row: CarriedRowRecord): boolean {
  if (row.launch === "conflict") {
    return true;
  }
  try {
    const token = claimedTokenIn(kept.dir, row);
    return token !== undefined && kept.disputed.has(token);
  } catch (error: unknown) {
    runtime.options.log(`seatd-pipe: a carried launch could not be read (${describeError(error)})`);
    return true;
  }
}

export type { Claims };
export { claimedTokenIn, claimsInTurns, claimsNow, isOwnerProven, isRefused, launchTokenOf };
