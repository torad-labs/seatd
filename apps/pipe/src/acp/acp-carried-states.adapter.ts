import { type Claims, claimsInTurns, claimsNow } from "./acp-carried-claims.adapter.ts";
import type { KeptFolder, Runtime } from "./acp-carried-folders.adapter.ts";
import { removableRow, stateOf, tokenIn } from "./acp-carried-held.adapter.ts";
import { originScopeOf } from "./acp-carried-launches.policy.ts";
import { batchesOf, nextTurn } from "./acp-carried-turns.adapter.ts";
import type { CarriedFound } from "./acp-session-deps.types.ts";

/*
 * The rows of the folders one translator holds, as many of them are read at once and as one is watched
 * (`acp-carried-held.adapter.ts`). Showing every carried row on a connection just opened reads every one of them, and
 * each read is of real files and of the host's process table: so they are read a bounded batch of rows at a time with
 * the event loop turning before each batch, and each folder's claims are read once for the whole reading instead of
 * once for each row. Nothing is signalled on such a reading: a Stop reads everything again, whole, in the turn that
 * dispatches it.
 */

/** `true` once the row's command is seen gone; nothing for a row nothing may be done through, or not verified. */
function watch(
  runtime: Runtime,
  rowId: string,
  claimsOf: (kept: KeptFolder) => Claims = (kept: KeptFolder): Claims => claimsNow(runtime, kept),
): Promise<boolean> | undefined {
  const held = removableRow(runtime, rowId);
  if (held === undefined) {
    return undefined;
  }
  if (originScopeOf(held.kept.owner.origin, runtime.options.host) !== "same") {
    return undefined;
  }
  const claims = claimsOf(held.kept);
  if (held.kept.isUnproven) {
    return undefined;
  }
  const token = tokenIn(runtime, held, claims);
  if (token === undefined || token === "ambiguous") {
    return undefined;
  }
  return held.kept.launches.watchCommand?.({ taskId: held.row.rowId, token });
}

/**
 * What the host says of each of `rowIds` now, a bounded batch of rows at a time with the event loop turning before
 * each batch, so that a control or the launcher's death is served while many rows are read. Each folder's claims are
 * read once for the whole reading, and a watch begun on what was found is begun on that same reading of them.
 */
function statesOf(runtime: Runtime, rowIds: readonly string[]): AsyncIterable<readonly CarriedFound[]> {
  const batches = batchesOf(rowIds);
  const reading = new Map<KeptFolder, Promise<Claims>>();
  const read = new Map<KeptFolder, Claims>();
  const claimsFor = async (kept: KeptFolder): Promise<Claims> => {
    const begun = reading.get(kept) ?? claimsInTurns(runtime, kept);
    reading.set(kept, begun);
    const claims = await begun;
    read.set(kept, claims);
    return claims;
  };
  const foundOf = async (rowId: string): Promise<CarriedFound> => ({
    rowId,
    state: await stateOf(runtime, rowId, claimsFor),
    watch: (): Promise<boolean> | undefined =>
      watch(runtime, rowId, (kept: KeptFolder): Claims => read.get(kept) ?? claimsNow(runtime, kept)),
  });
  let next = 0;
  return {
    [Symbol.asyncIterator]: (): AsyncIterator<readonly CarriedFound[]> => ({
      next: async (): Promise<IteratorResult<readonly CarriedFound[]>> => {
        const batch = batches[next];
        next += 1;
        if (batch === undefined) {
          return { done: true, value: undefined };
        }
        await nextTurn();
        return { done: false, value: await Promise.all(batch.map(foundOf)) };
      },
    }),
  };
}

export { statesOf, watch };
