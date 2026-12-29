import type { DrawerState } from "./acp-turn-drawer.types.ts";
import { flushOpenMessage } from "./acp-turn-results.service.ts";

/*
 * Whose turn the drawer draws. `agy` takes a model only as it starts, so a change made as a turn's `agy` goes idle
 * comes before the session has told that turn's end: the turn's last reply and its result still name the model that
 * ran it, and what tells Desktop of the change waits until they are written (`afterTurn`). A message that waited
 * behind the change goes to the `agy` started with it while Desktop's turn is still open, so that turn has no end
 * between the two: what the first `agy` wrote is closed as the message is given (`handOver`).
 */

interface DrawerTurnMethods {
  /** The model of the turn drawn now, or of what is drawn next when none is. */
  turnModel(): string;
  /**
   * The model a `set_model` switched to. `agy` takes it only as it starts, so the turn drawn now keeps the name of the
   * model that ran it.
   */
  setModel(model: string): void;
  /** Runs `run` once the turn drawn now was told its end, or another begins; at once when none is drawn. */
  afterTurn(run: () => void): void;
  /**
   * A message is given to `agy`. Where something waits for the turn's end, the `agy` that wrote the turn so far went
   * idle and wrote all it will: its reply is closed under its own model, with no end of the turn told, and what
   * waited is told before the message goes, so the `agy` that takes it writes the rest under the model picked.
   */
  handOver(): void;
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
    setModel: (model: string): void =>
      afterTurn((): void => {
        state.currentModel = model;
      }),
    handOver: (): void => {
      if (state.afterTurn.length > 0) {
        flushOpenMessage(state);
        tellAfterTurn(state);
      }
    },
    hasCallUnder: (id: string): boolean => state.lifecycle.byFace.has(id),
  };
}

export type { DrawerTurnMethods };
export { tellAfterTurn, turnMethodsOf };
