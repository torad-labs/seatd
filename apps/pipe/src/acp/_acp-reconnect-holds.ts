import type { CarriedFound, CarriedLaunches } from "./acp-session-deps.types.ts";

/*
 * What is found of a carried row's command, held back when a test of the connection-replacement scene says so
 * (`_acp-reconnect-scene.ts`). Nothing is given in place of the answer: it is the real one, handed on late, as it is
 * when the process table is slow to read. A test uses it to do something while that answer is on its way.
 */

/** One row's answer held back: `found` settles when the answer is in, and it is handed on at `release`. */
interface StateHold {
  readonly found: Promise<void>;
  release(): void;
}

/** The real reading of the rows, each batch handed on once every held row of it was released. */
async function* heldBatches(
  batches: AsyncIterable<readonly CarriedFound[]>,
  holds: ReadonlyMap<
    string,
    { readonly found: PromiseWithResolvers<void>; readonly released: Promise<void> }
  >,
): AsyncGenerator<readonly CarriedFound[]> {
  for await (const batch of batches) {
    for (const found of batch) {
      const held = holds.get(found.rowId);
      held?.found.resolve();
      await held?.released;
    }
    yield batch;
  }
}

function heldStates(real: CarriedLaunches): {
  readonly carried: CarriedLaunches;
  hold(rowId: string): StateHold;
} {
  const holds = new Map<
    string,
    { readonly found: PromiseWithResolvers<void>; readonly released: Promise<void> }
  >();
  return {
    carried: {
      ...real,
      stateOf: async (rowId: string): ReturnType<CarriedLaunches["stateOf"]> => {
        const found = await real.stateOf(rowId);
        const held = holds.get(rowId);
        held?.found.resolve();
        await held?.released;
        return found;
      },
      statesOf: (rowIds: readonly string[]): AsyncIterable<readonly CarriedFound[]> =>
        heldBatches(real.statesOf(rowIds), holds),
    },
    hold: (rowId: string): StateHold => {
      const found = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      holds.set(rowId, { found, released: released.promise });
      return { found: found.promise, release: (): void => released.resolve() };
    },
  };
}

export type { StateHold };
export { heldStates };
