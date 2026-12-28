import { type Claims, claimsNow, launchTokenOf } from "./acp-carried-claims.adapter.ts";
import { classUnder } from "./acp-carried-class.adapter.ts";
import { type KeptFolder, type LostRow, markUnproven, type Runtime } from "./acp-carried-folders.adapter.ts";
import { refusalOf, unresolvedWordsOf } from "./acp-carried-launches.policy.ts";
import { DOUBT_WORDS, doubtOf, type RowRead, rowIn, rowOfRead } from "./acp-carried-reads.adapter.ts";
import { type CarriedRowRecord, isRowId } from "./acp-carried-records.policy.ts";
import { discovered, isDoubted, rivalWhy } from "./acp-carried-rivals.adapter.ts";
import { isHistoryLost } from "./acp-command-stop-markers.adapter.ts";
import { describeError } from "./acp-error.policy.ts";
import type { CarriedRow, CarriedState, CommandStopResult, StopSignal } from "./acp-session-deps.types.ts";

/*
 * The rows of the folders one translator holds (`acp-carried-launches.adapter.ts`), as they are looked up and acted
 * on. A row is known by its id alone. Which rows are held is what the translator retains (`KeptFolder.members`, and
 * the rows lost with their connection); whether a row may be acted on is asked of its folder's own record of that id,
 * each time, and never of a listing.
 *
 * A row is acted on only while three things are known of it, each positively: it is the one row of its id in the
 * folders held; its record is there and is what this translator recorded; and its folder's records are known whole.
 * A record that cannot be read is none of those. It is not a row that is absent either: such a row stays held and
 * shown, as of a state not known, and nothing is signalled, watched or removed through it. A row that two folders
 * lay claim to is nobody's, and stays nobody's when one of the two can no longer be read (`Runtime.disputed`). So is
 * a row that outlived its connection with no record of it (`acp-carried-unkept.adapter.ts`): it is held by what this
 * translator knew of it, and whatever a folder says under its id is not asked.
 *
 * The folders held are not every folder a row of the id could be recorded in. So before anything is done through a
 * row, or its record removed, every folder this translator does not hold is asked as well, whole, in the turn that
 * acts (`rivalWhy`, `acp-carried-rivals.adapter.ts`). One that lays claim to the id makes the row nobody's for good,
 * as a second folder held does. One that could not be asked leaves the row unproven for good: a later asking that
 * finds nothing proves nothing of what an earlier one could not read. And nothing is asked while a take-over is
 * under way: a Stop waits until every folder an earlier translator left was looked at.
 *
 * Many rows are read, and a row watched, by `acp-carried-states.adapter.ts`.
 */

/** A row recorded in a folder this translator keeps, whose lease it holds: the one row of its id, read just now. */
interface HeldRow {
  readonly kind: "one";
  readonly kept: KeptFolder;
  readonly row: CarriedRowRecord;
}

/** A row this translator holds that nothing may be done through, and what was last known of it, when anything was. */
interface UnresolvedRow {
  readonly kind: "unresolved";
  /** `ambiguous` when more than one folder lays claim to its id; `unverified` when its own record is not known. */
  readonly why: "ambiguous" | "unverified";
  readonly row: CarriedRowRecord | undefined;
}

/** What one folder held says of a row id: what the translator retains under it, and what its record reads as now. */
interface RowClaim {
  readonly kept: KeptFolder;
  readonly member: CarriedRowRecord | undefined;
  readonly read: RowRead;
}

/** Every folder held that lays claim to `rowId`: by a row it is known to record, or by anything under that id. */
function claimsOn(runtime: Runtime, rowId: string): readonly RowClaim[] {
  const claims: RowClaim[] = [];
  for (const kept of runtime.kept.values()) {
    const member = kept.members.get(rowId);
    const read = rowIn(kept, rowId);
    if (member !== undefined || read.kind !== "absent") {
      claims.push({ kept, member, read });
    }
  }
  return claims;
}

/** Whether a connection still open shows a row of this id: a claim on the id that no folder held records yet. */
function isShownOpen(runtime: Runtime, rowId: string): boolean {
  return [...runtime.shown.values()].some((rows) => rows.has(rowId));
}

/**
 * Why nothing may be done through the row held under `rowId` as one lost with its connection, or left unread at a
 * take-over; nothing when it is not such a row. A second claim on its id, by a folder held other than its own or by
 * a connection still open, makes it nobody's for good: a conflict is not unseen because one of its records cannot
 * be read, and stays seen once either claim is gone.
 */
function lostWhy(runtime: Runtime, rowId: string): "ambiguous" | LostRow["why"] | undefined {
  const lost = runtime.lost.get(rowId);
  if (lost === undefined) {
    return undefined;
  }
  if (isShownOpen(runtime, rowId) || claimsOn(runtime, rowId).some((claim) => claim.kept.dir !== lost.dir)) {
    runtime.disputed.add(rowId);
  }
  if (runtime.disputed.has(rowId)) {
    return "ambiguous";
  }
  return lost.why;
}

/**
 * The row this translator holds under `rowId`; nothing when no folder it holds lays any claim to that id. Only a row
 * that one folder alone claims, by a record that is there and is what was recorded, is answered as one to act on.
 * More than one claim, a connection still open that shows a row of the id among them, makes the row nobody's for
 * good; a claim that is not proven makes its folder unproven for good. What the folders not held were found to say
 * of the id is held to as well (`rivalWhy`); they are asked by whoever acts on the row, not here.
 */
function heldRow(runtime: Runtime, rowId: string): HeldRow | UnresolvedRow | undefined {
  if (!isRowId(rowId)) {
    return undefined;
  }
  const claims = claimsOn(runtime, rowId);
  const [claim, ...others] = claims;
  if (claim === undefined) {
    return undefined;
  }
  if (others.length > 0 || isShownOpen(runtime, rowId)) {
    runtime.disputed.add(rowId);
  }
  if (runtime.disputed.has(rowId)) {
    const known = claims.map((one) => one.member ?? rowOfRead(one.read)).find((row) => row !== undefined);
    return { kind: "unresolved", why: "ambiguous", row: known };
  }
  const doubt = doubtOf(claim.member, claim.read);
  if (doubt !== undefined || claim.read.kind !== "row") {
    markUnproven(runtime, claim.kept, DOUBT_WORDS[doubt ?? "unread"]);
    return { kind: "unresolved", why: "unverified", row: claim.member ?? rowOfRead(claim.read) };
  }
  if (isDoubted(runtime, rowId)) {
    return { kind: "unresolved", why: "unverified", row: claim.read.row };
  }
  return { kind: "one", kept: claim.kept, row: claim.read.row };
}

function carriedRowOf(runtime: Runtime, row: CarriedRowRecord): CarriedRow {
  const { rowId, toolUseId, isBackgrounded, generation, task, ofCall } = row;
  const description = runtime.descriptions.get(rowId);
  const told = { rowId, toolUseId, isBackgrounded, generation, task, ofCall, description, stop: row.stop };
  return { ...told, taskType: "local_bash" };
}

/**
 * Every row held, each id once, as the translator retains them: the rows lost with their connection, and every row
 * each folder held is known to record. Nothing is read for it, so no row is missing from it because a record could
 * not be read just now. A row two folders record is shown as one, and is nobody's.
 */
function carriedRowsOf(runtime: Runtime): readonly CarriedRow[] {
  const rows = new Map<string, CarriedRow>();
  for (const lost of runtime.lost.values()) {
    rows.set(lost.row.rowId, carriedRowOf(runtime, lost.row));
  }
  for (const kept of runtime.kept.values()) {
    for (const row of kept.members.values()) {
      if (!rows.has(row.rowId)) {
        rows.set(row.rowId, carriedRowOf(runtime, row));
      }
    }
  }
  return [...rows.values()];
}

/** The row held under `rowId`, as it is known now; nothing when none is held, or nothing is known of the one that is. */
function carriedRowUnder(runtime: Runtime, rowId: string): CarriedRow | undefined {
  const lost = runtime.lost.get(rowId);
  if (lost !== undefined) {
    return carriedRowOf(runtime, lost.row);
  }
  const row = heldRow(runtime, rowId)?.row;
  if (row === undefined) {
    return undefined;
  }
  return carriedRowOf(runtime, row);
}

/** The row when something may be done through it; else why not: it is nobody's, or its folder is unproven. */
function usableOf(held: HeldRow | UnresolvedRow): HeldRow | "ambiguous" | "unverified" {
  if (held.kind === "unresolved") {
    return held.why;
  }
  if (held.kept.isUnproven) {
    return "unverified";
  }
  return held;
}

/** The claims of a folder, as whoever asks reads them: once for a whole reading, or now. */
type ClaimsFor = (kept: KeptFolder) => Claims | Promise<Claims>;

async function stateOf(
  runtime: Runtime,
  rowId: string,
  claimsFor: ClaimsFor = (kept: KeptFolder): Claims => claimsNow(runtime, kept),
): Promise<CarriedState | undefined> {
  const lost = lostWhy(runtime, rowId);
  if (lost !== undefined) {
    return { kind: "unresolved", words: unresolvedWordsOf(lost) };
  }
  const found = heldRow(runtime, rowId);
  if (found === undefined) {
    return undefined;
  }
  const held = usableOf(found);
  if (typeof held === "string") {
    return { kind: "unresolved", words: unresolvedWordsOf(held) };
  }
  const claims = await claimsFor(held.kept);
  if (held.kept.isUnproven) {
    return { kind: "unresolved", words: unresolvedWordsOf("unverified") };
  }
  const token = tokenIn(runtime, held, claims);
  const state = await classUnder(runtime, held.kept, token);
  if (state.kind === "unresolved") {
    return { kind: "unresolved", words: unresolvedWordsOf(state.reason) };
  }
  if (state.kind === "restored" && isHistoryLost(held.kept.dir, token)) {
    // It runs as recorded, and what an earlier Stop did to it is not known: it is not said to be stoppable.
    return { kind: "unresolved", words: unresolvedWordsOf("historyLost") };
  }
  return state;
}

/** The launch a held row is of, by its token; nothing when what its name says could not be read. */
function tokenIn(runtime: Runtime, held: HeldRow, claims: Claims): string | "ambiguous" | undefined {
  try {
    return launchTokenOf(held.kept, claims, held.row);
  } catch (error: unknown) {
    runtime.options.log(`seatd-pipe: a carried launch could not be read (${describeError(error)})`);
    return undefined;
  }
}

/**
 * The launch to stop for a row whose command was found running a moment ago, asked in the turn that dispatches the
 * stop: the row must still be the one row of its id, by a record that is still what was recorded, in the very folder
 * it was found in, held under the lease it was held under, and still name the launch that was looked at, which no
 * row of another name claims now. Everything is read again here, whole, and nothing is taken from the reading that
 * found the row: the folders this translator does not hold among it, each asked again whether it lays claim to the
 * id. A folder let go, taken by another translator or kept anew since is not this one, whatever its path. Nothing is
 * dispatched while a take-over is under way: what it has not looked at yet is not known.
 */
function dispatchOf(
  runtime: Runtime,
  looked: HeldRow & { readonly token: string | undefined },
): CommandStopResult | { readonly kept: KeptFolder; readonly token: string } | undefined {
  const { kept } = looked;
  const rival = rivalWhy(runtime, looked.row.rowId);
  const now = heldRow(runtime, looked.row.rowId);
  if (now === undefined || runtime.kept.get(kept.dir) !== kept || !runtime.leases.has(kept.dir)) {
    return undefined;
  }
  if (rival !== undefined) {
    return { outcome: rival };
  }
  if (runtime.takingNow > 0) {
    runtime.options.log(
      `seatd-pipe: a carried row's stop was not made: a take-over began meanwhile (task=${looked.row.rowId})`,
    );
    return { outcome: "unverified" };
  }
  if (now.kind === "unresolved" && now.why === "ambiguous") {
    return { outcome: "ambiguous" };
  }
  if (isDoubted(runtime, looked.row.rowId)) {
    return { outcome: "unverified" };
  }
  if (now.kind === "unresolved") {
    // Its record is not the one that was looked at: which launch it is of is not known now.
    return { outcome: "unidentified" };
  }
  if (now.kept !== kept) {
    return undefined;
  }
  const claims = claimsNow(runtime, kept);
  if (kept.isUnproven) {
    return { outcome: "unverified" };
  }
  const token = tokenIn(runtime, now, claims);
  if (token === "ambiguous") {
    return { outcome: "ambiguous" };
  }
  if (token === undefined || token !== looked.token) {
    return { outcome: "unidentified" };
  }
  return { kept, token };
}

/**
 * Stops the row's command, when it is the very process its launch record names, running where the record was made;
 * else answers what it is, and signals nothing. What was found of the command is of the moment before the wait, so
 * the row is looked up again before anything is dispatched (`dispatchOf`), and the stop core verifies the process
 * again before it signals. Nothing when this translator no longer holds the row.
 *
 * A take-over under way is waited out first, on its own end and on no clock: until every folder an earlier translator
 * left was looked at, the folders held are a part of what there is. Then every folder not held is asked whether it
 * lays claim to the row's id, before the host is asked anything and again in the turn that dispatches.
 */
async function stop(
  runtime: Runtime,
  rowId: string,
  again?: StopSignal,
): Promise<CommandStopResult | undefined> {
  if (runtime.takingNow > 0) {
    await discovered(runtime);
  }
  const lost = lostWhy(runtime, rowId);
  if (lost !== undefined) {
    // Nothing recorded says which process the row's command is: nothing is looked up for it, and nothing signalled.
    return { outcome: lost };
  }
  const found = heldRow(runtime, rowId);
  if (found === undefined) {
    return undefined;
  }
  const held = usableOf(found);
  if (typeof held === "string") {
    return { outcome: held };
  }
  const rival = rivalWhy(runtime, rowId);
  if (rival !== undefined) {
    return { outcome: rival };
  }
  const claims = claimsNow(runtime, held.kept);
  if (held.kept.isUnproven) {
    return { outcome: "unverified" };
  }
  const token = tokenIn(runtime, held, claims);
  if (token === "ambiguous") {
    return { outcome: "ambiguous" };
  }
  const state = await classUnder(runtime, held.kept, token);
  if (state.kind !== "restored") {
    return { outcome: refusalOf(state) };
  }
  const dispatch = dispatchOf(runtime, { ...held, token });
  if (dispatch === undefined || "outcome" in dispatch) {
    return dispatch;
  }
  return await dispatch.kept.launches.stopCommand({ taskId: rowId, token: dispatch.token, again });
}

/**
 * The row when something may be done through it or its record removed: never one that more than one folder claims,
 * held or not, one whose record or whose folder's records are not known, one that a folder which could not be asked
 * may record as well, or one lost with its connection.
 */
function removableRow(runtime: Runtime, rowId: string): HeldRow | undefined {
  const found = heldRow(runtime, rowId);
  if (found === undefined || runtime.lost.has(rowId)) {
    return undefined;
  }
  const held = usableOf(found);
  if (typeof held === "string" || rivalWhy(runtime, rowId) !== undefined) {
    return undefined;
  }
  return held;
}

export { carriedRowsOf, carriedRowUnder, heldRow, removableRow, stateOf, stop, tokenIn };
