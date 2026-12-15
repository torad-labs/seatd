import type { CarriedLaunches } from "./acp-session-deps.types.ts";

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
