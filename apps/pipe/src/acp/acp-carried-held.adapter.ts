import { classIn, heldLaunchTokenIn } from "./acp-carried-class.adapter.ts";
import { type KeptFolder, type Runtime, rowIn, rowsIn } from "./acp-carried-folders.adapter.ts";
import { originScopeOf, refusalOf, unresolvedWordsOf } from "./acp-carried-launches.policy.ts";
import { type CarriedRowRecord, isRowId } from "./acp-carried-records.policy.ts";
import type { CarriedRow, CarriedState, CommandStopResult } from "./acp-session-deps.types.ts";

/*
 * The rows of the folders one translator holds (`acp-carried-launches.adapter.ts`), as they are looked up and acted
 * on. A row is known by its id alone and read from its folder's own record of that id, never from a listing. A row is
 * acted on only while it is the one row of its id in the folders held, in a folder whose records were read whole when
 * it was kept: a row two folders record is nobody's, and a row of an unproven folder is shown and left as it is. So
 * is a row that outlived its connection with no record of it (`acp-carried-unkept.adapter.ts`): it is held here by
 * what this translator knew of it, and whatever a folder says under its id is not asked.
 */

/** A row recorded in a folder this translator keeps, whose lease it holds. */
interface HeldRow {
  readonly kept: KeptFolder;
  readonly row: CarriedRowRecord;
}

/**
 * The one row this translator holds under `rowId`, read from its folder's own record of that id, not from a listing;
 * `duplicate` when more than one folder it holds records a row of that id, which is then nobody's to act on.
 */
function heldRow(runtime: Runtime, rowId: string): HeldRow | "duplicate" | undefined {
  if (!isRowId(rowId)) {
    return undefined;
  }
  let found: HeldRow | undefined;
  for (const kept of runtime.kept.values()) {
    const row = rowIn(kept, rowId);
    if (row !== undefined && found !== undefined) {
      return "duplicate";
    }
    if (row !== undefined) {
      found = { kept, row };
    }
  }
  return found;
}

function carriedRowOf(runtime: Runtime, row: CarriedRowRecord): CarriedRow {
  return {
    rowId: row.rowId,
    toolUseId: row.toolUseId,
    taskType: "local_bash",
    isBackgrounded: row.isBackgrounded,
    generation: row.generation,
    description: runtime.descriptions.get(row.rowId),
  };
}

/**
 * Every row held, each id once: the rows lost with their connection, and every row of every folder held. A row two
 * folders record is shown as one, and is nobody's.
 */
function carriedRowsOf(runtime: Runtime): readonly CarriedRow[] {
  const rows = new Map<string, CarriedRow>();
  for (const lost of runtime.lost.values()) {
    rows.set(lost.row.rowId, carriedRowOf(runtime, lost.row));
  }
  for (const kept of runtime.kept.values()) {
    for (const row of rowsIn(kept.dir, kept.generation).rows) {
      if (!rows.has(row.rowId)) {
        rows.set(row.rowId, carriedRowOf(runtime, row));
      }
    }
  }
  return [...rows.values()];
}

/** The row held under `rowId`, by its own record; a row two folders record is answered as the first of them. */
function carriedRowUnder(runtime: Runtime, rowId: string): CarriedRow | undefined {
  const lost = runtime.lost.get(rowId);
  if (lost !== undefined) {
    return carriedRowOf(runtime, lost.row);
  }
  const held = heldRow(runtime, rowId);
  if (held === "duplicate") {
    return carriedRowsOf(runtime).find((row) => row.rowId === rowId);
  }
  if (held === undefined) {
    return undefined;
  }
  return carriedRowOf(runtime, held.row);
}

/** The row when something may be done through it; else why not: two folders record its id, or its folder is unproven. */
function usableOf(held: HeldRow | "duplicate"): HeldRow | "ambiguous" | "unverified" {
  if (held === "duplicate") {
    return "ambiguous";
  }
  if (held.kept.isUnproven) {
    return "unverified";
  }
  return held;
}

async function stateOf(runtime: Runtime, rowId: string): Promise<CarriedState | undefined> {
  const lost = runtime.lost.get(rowId);
  if (lost !== undefined) {
    return { kind: "unresolved", words: unresolvedWordsOf(lost.why) };
  }
  const found = heldRow(runtime, rowId);
  if (found === undefined) {
    return undefined;
  }
  const held = usableOf(found);
  if (typeof held === "string") {
    return { kind: "unresolved", words: unresolvedWordsOf(held) };
  }
  const state = await classIn(runtime, held.kept, held.row);
  if (state.kind === "unresolved") {
    return { kind: "unresolved", words: unresolvedWordsOf(state.reason) };
  }
  return state;
}

/**
 * The launch to stop for a row whose command was found running a moment ago, asked in the turn that dispatches the
 * stop: the row must still be the one row of its id, in the very folder it was found in, held under the lease it was
 * held under, and still name the launch that was looked at. A folder let go, taken by another translator or kept
 * anew since is not this one, whatever its path.
 */
function dispatchOf(
  runtime: Runtime,
  looked: HeldRow & { readonly token: string | undefined },
): CommandStopResult | { readonly kept: KeptFolder; readonly token: string } | undefined {
  const now = heldRow(runtime, looked.row.rowId);
  if (now === "duplicate") {
    return { outcome: "ambiguous" };
  }
  const { kept } = looked;
  if (
    now === undefined ||
    now.kept !== kept ||
    runtime.kept.get(kept.dir) !== kept ||
    !runtime.leases.has(kept.dir)
  ) {
    return undefined;
  }
  const token = heldLaunchTokenIn(runtime, kept, now.row);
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
 */
async function stop(runtime: Runtime, rowId: string): Promise<CommandStopResult | undefined> {
  const lost = runtime.lost.get(rowId);
  if (lost !== undefined) {
    // Nothing recorded says which process the row's command is: nothing is looked up for it, and nothing signalled.
    return { outcome: lost.why };
  }
  const found = heldRow(runtime, rowId);
  if (found === undefined) {
    return undefined;
  }
  const held = usableOf(found);
  if (typeof held === "string") {
    return { outcome: held };
  }
  const token = heldLaunchTokenIn(runtime, held.kept, held.row);
  if (token === "ambiguous") {
    return { outcome: "ambiguous" };
  }
  const state = await classIn(runtime, held.kept, held.row);
  if (state.kind !== "restored") {
    return { outcome: refusalOf(state) };
  }
  const dispatch = dispatchOf(runtime, { ...held, token });
  if (dispatch === undefined || "outcome" in dispatch) {
    return dispatch;
  }
  return await dispatch.kept.launches.stopCommand({ taskId: rowId, token: dispatch.token });
}

/**
 * The row when something may be done through it or its record removed: never one two folders record, one of a
 * folder whose records are unproven, or one lost with its connection.
 */
function removableRow(runtime: Runtime, rowId: string): HeldRow | undefined {
  const found = heldRow(runtime, rowId);
  if (found === undefined || runtime.lost.has(rowId)) {
    return undefined;
  }
  const held = usableOf(found);
  if (typeof held === "string") {
    return undefined;
  }
  return held;
}

/** `true` once the row's command is seen gone; nothing for a row nothing may be done through, or not verified. */
function watch(runtime: Runtime, rowId: string): Promise<boolean> | undefined {
  const held = removableRow(runtime, rowId);
  if (held === undefined) {
    return undefined;
  }
  if (originScopeOf(held.kept.origin, runtime.options.host) !== "same") {
    return undefined;
  }
  const token = heldLaunchTokenIn(runtime, held.kept, held.row);
  if (token === undefined || token === "ambiguous") {
    return undefined;
  }
  return held.kept.launches.watchCommand?.({ taskId: held.row.rowId, token });
}

export { carriedRowsOf, carriedRowUnder, removableRow, stateOf, stop, watch };
