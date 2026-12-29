import type { DrawerState } from "./acp-turn-drawer.types.ts";

/*
 * Whose turn the drawer draws. `agy` takes a model only as it starts, so a change made as a turn's `agy` goes idle
 * comes before the session has told that turn's end: the turn's last reply and its result still name the model that
 * ran it, and what tells Desktop of the change waits until they are written (`afterTurn`).
 */

interface DrawerTurnMethods {
  /** The model of the turn drawn now, or of what is drawn next when none is. */
  turnModel(): string;
  /**
   * The model a `set_model` switched to. One a running agent took names the rest of the turn too; one that is taken
   * only as `agy` starts (`isFromNextTurn`) leaves the turn drawn now to the model that ran it.
   */
  setModel(model: string, when: { readonly isFromNextTurn: boolean }): void;
  /** Runs `run` once the turn drawn now was told its end, or another begins; at once when none is drawn. */
  afterTurn(run: () => void): void;
  /** Whether Desktop was told a call of this connection under `id`. */
  hasCallUnder(id: string): boolean;
}

/** The turn drawn was told its end, or another begins: what waited for that is run, in the order it came. */
function tellAfterTurn(state: DrawerState): void {
  for (const run of state.afterTurn.splice(0)) {
    run();
  }
}

function turnMethodsOf(state: DrawerState): DrawerTurnMethods {
  const afterTurn = (run: () => void): void => {
    if (state.isTurnActive) {
      state.afterTurn.push(run);
    } else {
      run();
    }
  };
  return {
    turnModel: (): string => state.currentModel,
    afterTurn,
    setModel: (model: string, when: { readonly isFromNextTurn: boolean }): void => {
      const set = (): void => {
        state.currentModel = model;
      };
      if (when.isFromNextTurn) {
        afterTurn(set);
      } else {
        set();
      }
    },
    hasCallUnder: (id: string): boolean => state.lifecycle.byFace.has(id),
  };
}

export type { DrawerTurnMethods };
export { tellAfterTurn, turnMethodsOf };
