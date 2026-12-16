import { listRowIdsSync } from "../adapters/host-files/launch-carry-files.adapter.ts";
import {
  readLaunchBindingSync,
  readLaunchClaimantsSync,
} from "../adapters/host-files/launch-witness-files.adapter.ts";
import { type KeptFolder, markUnproven, type Runtime } from "./acp-carried-folders.adapter.ts";
import { isOwnerAsWritten } from "./acp-carried-owner.policy.ts";
import { DOUBT_WORDS, doubtOf, ownerIn, rowIn, rowOfRead } from "./acp-carried-reads.adapter.ts";
import type { CarriedRowRecord } from "./acp-carried-records.policy.ts";
import { recalledIn, refuseLaunch } from "./acp-carried-refusals.adapter.ts";
import { eachBatch } from "./acp-carried-turns.adapter.ts";
import { describeError } from "./acp-error.policy.ts";
import { type LaunchOwnership, launchOwnershipOf } from "./acp-launch-owner.policy.ts";
import { launchNameOfTask } from "./acp-launch-witness.policy.ts";

/*
 * Which launch each row of a kept folder is of (`acp-carried-launches.policy.ts`). A command is reached through a
 * launch, and a launch is one invocation's. A row lays claim to a launch by the token its own connection bound it
 * to, or, while it was bound to none, by what is recorded under the one name it waits by. Whether a launch found
 * under that name is the row's own is the same one decision its connection made of it (`acp-launch-owner.policy.ts`):
 * it is, only when the launch's own record names the id `agy` gave the row's call. A name gives no launch.
 *
 * Rows are told to be one invocation's by what their records say of it (`CarriedRowRecord.invocation`), never by a
 * name they share: two invocations may bear one name. The two rows of one invocation are one claimant. Rows of two
 * invocations that lay claim to one launch make it nobody's, whichever of them was bound and whichever is asked about
 * first: nothing is stopped or watched through it, and it stays nobody's for as long as this translator runs, though
 * one of the rows has since ended or the refusal could not be written. A row recorded before its invocation was
 * written is known to be of the same invocation as no other row, so a launch two such rows claim is nobody's too,
 * and one such row with a launch of its own keeps it.
 *
 * That a launch is nobody's is a fact about the launch, and is recorded as one, under the launch's token
 * (`acp-carried-refusals.adapter.ts`). No row's record is rewritten for it: each row goes on saying what it claims.
 * A row whose own record says `conflict` was refused on its connection, before it was carried, and is of no launch
 * that can be told.
 *
 * So no row is given a launch before every row the translator retains for the folder was asked what it claims, and
 * a row that waits by a name claims every launch recorded under that name, its own or not. When what a row may
 * claim cannot be told (what is recorded under its name is cut short, is no binding, or cannot be read) it may be
 * any launch of the folder: no launch of the folder is then one row's, and the folder is unproven from then on
 * (`markUnproven`), whatever a later reading finds. A row bound to a launch is never looked up by its name again:
 * its token is its claim. The claims of a folder are read once for all the rows asked about in one reading of the
 * folders (`claimsInTurns`), a bounded batch at a time, and read again, whole and in one turn, by a Stop in the turn
 * that dispatches it (`claimsNow`).
 *
 * Reading the claims also holds the folder to what the translator knows it to record. A record that is gone though
 * nobody ended its row, one that cannot be read, one that is not what was recorded and one nobody here recorded each
 * make the folder unproven, and nothing is then written to it: what is not known is left as it is. So does an owner
 * record that no longer reads as the one the folder was kept by: what a launch of the folder is verified against is
 * where the folder says it was recorded.
 */

/** What the rows retained for one folder claim of its launches, as it was read. */
interface Claims {
  /** False when a claim could not be told, or the folder is unproven: no launch of it can then be told to be one row's. */
  readonly isComplete: boolean;
}

/** One row's claim: the row, and every launch it lays claim to, by their tokens. */
interface Claim {
  readonly row: CarriedRowRecord;
  readonly tokens: readonly string[];
  /** What is recorded under the row's name cannot be one launch of its invocation alone. */
  readonly isContradicted: boolean;
}

/** What is gathered of a folder's claims while its rows are read. */
interface Tally {
  readonly claims: Claim[];
}

/**
 * The id `agy` gave the call of a row's invocation, as the row's record says it: the name its invocation is recorded
 * by, or, for a row recorded before that was written, the name it waits by. Nothing when that is a task's name: a
 * task's name says nothing of which call it is of.
 */
function callIdOf(row: CarriedRowRecord): string | undefined {
  let name = row.launchName;
  if (row.invocation !== undefined) {
    name = row.invocation.slice(0, row.invocation.lastIndexOf("#"));
  }
  if (name.includes("/")) {
    return undefined;
  }
  return name;
}

/**
 * Whose the launch recorded under a waiting row's name is, by the one decision of that. The row's name is its call's
 * own id, which the launch's record must name too; under any other name nothing recorded is the row's own. And once
 * `agy` had named the task of the row's invocation, as the row's record says, the launch must have been announced as
 * that task: the id alone does not say which use of it a launch is of.
 */
function ownershipIn(dir: string, row: CarriedRowRecord): LaunchOwnership {
  const name = launchNameOfTask(row.launchName);
  if (name === undefined) {
    return { kind: "none" };
  }
  const callId = callIdOf(row);
  const named = readLaunchBindingSync(dir, name);
  const { task } = row;
  if (name === callId) {
    return launchOwnershipOf({ callId, held: undefined, underCall: named, underTask: undefined, task });
  }
  return launchOwnershipOf({ callId, held: undefined, underCall: undefined, underTask: named, task });
}

/**
 * The launch a row lays claim to as its own: the one it was bound to, or, while it waits, the one recorded under its
 * name that is its invocation's by the one decision. Nothing for a row that is of no one launch that can be told.
 */
function claimedTokenIn(dir: string, row: CarriedRowRecord): string | undefined {
  if (row.launch === "conflict" || row.launch === "unnamed") {
    return undefined;
  }
  if (row.launch !== undefined) {
    return row.launch;
  }
  const owned = ownershipIn(dir, row);
  if (owned.kind === "own") {
    return owned.token;
  }
  return undefined;
}

/**
 * Every launch a row lays claim to: the one it was bound to, or, while it waits, each one recorded under its name,
 * whether or not it could be the row's own. `unknown` when what is recorded under that name cannot be told.
 */
function claimIn(dir: string, row: CarriedRowRecord): Claim | "unknown" {
  if (row.launch === "conflict" || row.launch === "unnamed") {
    return { row, tokens: [], isContradicted: false };
  }
  if (row.launch !== undefined) {
    return { row, tokens: [row.launch], isContradicted: false };
  }
  const name = launchNameOfTask(row.launchName);
  if (name === undefined) {
    return { row, tokens: [], isContradicted: false };
  }
  const tokens = readLaunchClaimantsSync(dir, name);
  if (tokens === "unreadable") {
    return "unknown";
  }
  return { row, tokens: tokens ?? [], isContradicted: ownershipIn(dir, row).kind === "refused" };
}

/**
 * Adds what a retained row claims, as the row was last known. A claim that cannot be told may be of any launch of the
 * folder: the folder is unproven from then on, and no launch of it is one row's.
 */
function tallyClaim(
  runtime: Runtime,
  tally: Tally,
  claimed: { readonly kept: KeptFolder; readonly row: CarriedRowRecord },
): void {
  const { kept, row } = claimed;
  let claim: Claim | "unknown" = "unknown";
  try {
    claim = claimIn(kept.dir, row);
  } catch (error: unknown) {
    runtime.options.log(`seatd-pipe: a carried launch could not be read (${describeError(error)})`);
  }
  if (claim === "unknown") {
    markUnproven(runtime, kept, "what a row of it waits for its launch by could not be read whole");
    return;
  }
  tally.claims.push(claim);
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
      tallyClaim(runtime, tally, { kept, row });
    }
  }
}

/**
 * Which claimant a row is: its invocation, as its record says it, so that the two rows of one invocation are one
 * claimant; or the row alone, for a record that does not say, which is known to be of one invocation with no other.
 */
function claimantOf(row: CarriedRowRecord): string {
  if (row.invocation === undefined) {
    return `row ${row.rowId}`;
  }
  return `invocation ${row.invocation}`;
}

/**
 * Settles what was tallied: a launch that rows of more than one invocation lay claim to is nobody's from now on, by
 * the one record of that (`refuseLaunch`), as is every launch the folder already records so. The rows lost with the
 * folder's connection lay their claims too: nothing records them, and what they were shown as is still a claim.
 */
function settled(runtime: Runtime, kept: KeptFolder, tally: Tally): Claims {
  for (const lost of runtime.lost.values()) {
    if (lost.dir === kept.dir) {
      tallyClaim(runtime, tally, { kept, row: lost.row });
    }
  }
  const claimants = new Map<string, Set<string>>();
  for (const claim of tally.claims) {
    for (const token of claim.tokens) {
      const laying = claimants.get(token) ?? new Set<string>();
      claimants.set(token, laying);
      laying.add(claimantOf(claim.row));
    }
  }
  const recorded = recalledIn(runtime, kept);
  for (const [token, laying] of claimants) {
    if (laying.size > 1) {
      refuseLaunch(runtime, kept, { token, recorded });
    }
  }
  return { isComplete: !kept.isUnproven };
}

/**
 * Whether the folder's owner record, read now, is the one it was kept by, whole (`isOwnerAsWritten`): the same
 * connection's, recorded where it was, and of the session and launcher this translator wrote on it.
 */
function isOwnerProven(runtime: Runtime, kept: KeptFolder): boolean {
  return isOwnerAsWritten(ownerIn(kept.dir, runtime.options), kept.owner);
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
  const tally: Tally = { claims: [] };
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
  const tally: Tally = { claims: [] };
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
 * under its call's own id, is of the one launch recorded under that id for that call; a row recorded as having no such
 * name is of no launch that can be told. A launch that rows of two invocations claim is nobody's, to each row that
 * lays claim to it whether or not it could be that row's own, and so is every launch of a folder whose claims could
 * not all be told.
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
  if (row.launch !== undefined) {
    if (kept.disputed.has(row.launch) || !claims.isComplete) {
      return "ambiguous";
    }
    return row.launch;
  }
  const claim = claimIn(kept.dir, row);
  if (claim === "unknown" || claim.isContradicted || claim.tokens.some((token) => kept.disputed.has(token))) {
    // A launch its name finds is nobody's, its own or not: the row is of no launch that can be told.
    return "ambiguous";
  }
  const owned = ownershipIn(kept.dir, row);
  if (owned.kind === "none") {
    return undefined;
  }
  if (owned.kind !== "own" || !claims.isComplete) {
    return "ambiguous";
  }
  return owned.token;
}

/**
 * Whether a row is of a launch already known to be nobody's: by what its own record says, by what is recorded under
 * its name, by what the folder records of a launch it lays claim to, or by what this translator has seen claimed of
 * one. A row whose claim cannot be told is taken for one.
 */
function isRefused(runtime: Runtime, kept: KeptFolder, row: CarriedRowRecord): boolean {
  if (row.launch === "conflict") {
    return true;
  }
  try {
    recalledIn(runtime, kept);
    const claim = claimIn(kept.dir, row);
    return (
      claim === "unknown" || claim.isContradicted || claim.tokens.some((token) => kept.disputed.has(token))
    );
  } catch (error: unknown) {
    runtime.options.log(`seatd-pipe: a carried launch could not be read (${describeError(error)})`);
    return true;
  }
}

export type { Claims };
export { claimedTokenIn, claimsInTurns, claimsNow, isOwnerProven, isRefused, launchTokenOf };
