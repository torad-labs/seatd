import type { Violation } from "./_acp-ownership-accepted.ts";
import type { Run, Use } from "./_acp-ownership-run.ts";
import { isGone } from "./_acp-ownership-waits.ts";

/*
 * Desktop's inventory in a run of the ownership model (`_acp-ownership-model-checks.ts`): the rows it was shown and
 * has not been told the end of. A command may still run for as long as the system has its group and `agy` has not
 * said that its call is over: left open, left by the end of its turn, or left running as a task. While it may, one
 * row of its invocation must stay Desktop's to stop. A row told over while its command may still run, with no other
 * row of the invocation left, leaves a running command nobody can stop.
 */

const UNLISTED = "a command that may still run was left with no row";

/** Whether `agy` said the use is over: answered, and not as left running. */
function isSaidOver(use: Use): boolean {
  return use.isAnswered && use.leftAt === undefined;
}

/** The invocations whose command may still run and that Desktop has no row of left. */
function unlisted(run: Run): readonly Omit<Violation, "step" | "during">[] {
  return run.uses
    .filter((use) => {
      const rows = run.rows.filter((row) => row.use === use);
      const isRunningOn = run.shells.some((shell) => shell.use === use && !isGone(run, shell));
      return isRunningOn && !isSaidOver(use) && rows.length > 0 && rows.every((row) => row.isToldOver);
    })
    .map(() => ({
      invariant: "every command that may still run keeps a row Desktop can stop" as const,
      subject: UNLISTED,
    }));
}

export { unlisted };
