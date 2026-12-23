import { isClosed } from "./_acp-ownership-agent-ops.ts";
import type { TurnEnd } from "./_acp-ownership-model-ops.ts";
import { openConnection, type Run, skipped } from "./_acp-ownership-run.ts";
import { awaited, turnsOver } from "./_acp-ownership-waits.ts";

/*
 * The end of a turn in a run of the ownership model (`_acp-ownership-model.ts`), over whatever call `agy` still has
 * open. Desktop interrupts the turn, which ends the process `agy` runs in, as a Stop does while `agy` has left nothing
 * running in the background (`AgyPipe.stop`); or `agy` ends it by itself. Either way the call is over for `agy` from
 * then on, which may use the call's id again: what its hook is then asked about is the next use, never the one the
 * turn ended over.
 */

/** The open connection's turn ends as `by` says, and every use still open on it is over for `agy`. */
async function endTurn(run: Run, by: TurnEnd): Promise<void> {
  const connection = openConnection(run);
  if (connection === undefined || !connection.isTurnOpen) {
    skipped(run, "no turn is open");
    return;
  }
  const { desk } = connection;
  const turns = turnsOver(desk);
  if (by === "cancel") {
    desk.desk.interrupt(`interrupt-${run.step}`);
  } else {
    await run.stage.endTurn();
  }
  // The turn's end is what the session tells Desktop of it; it cannot come once the session or its `agy` is gone.
  const cannot = async (): Promise<boolean> => desk.desk.isOver() || (await isClosed(connection));
  if (!(await awaited(run, { what: "the turn's end", has: () => turnsOver(desk) > turns, cannot }))) {
    skipped(run, "the turn did not end");
    return;
  }
  connection.isTurnOpen = false;
  connection.hasAgy = by === "itself";
  for (const use of run.uses) {
    if (use.connection === connection && !use.isAnswered) {
      use.isCutOff = true;
    }
  }
}

export { endTurn };
