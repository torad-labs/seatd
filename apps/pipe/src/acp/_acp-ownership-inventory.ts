import type { Violation } from "./_acp-ownership-accepted.ts";
import { type Run, taskOf, type Use } from "./_acp-ownership-run.ts";
import { isGone } from "./_acp-ownership-waits.ts";

/*
 * Desktop's inventory in a run of the ownership model (`_acp-ownership-model-checks.ts`): the rows it was shown and
 * has not been told the end of. A command may still run for as long as the system has its group and `agy` has not
 * said that its call is over: left open, left by the end of its turn, or left running as a task. While it may, one
 * row of its invocation must stay Desktop's to stop. A row told over while its command may still run, with no other
 * row of the invocation left, leaves a running command nobody can stop.
 *
 * One shape of that is said in words of its own, because it alone is accepted (`_acp-ownership-accepted.ts`): `agy`
 * leaves two calls of different ids running under one task name, each launched at that task's step. Desktop is shown
 * the task once, as the row of the call answered first, and both calls' own rows are over: the second call's command
 * has no row of its own, and a Stop of the one row cannot say which of the two it means.
 */

const UNLISTED = "a command that may still run was left with no row";
const SHARES_A_TASK = "one of two calls left running under one task name was left with no row of its own";

/** Whether the use has one launch, announced at the step whose task it was left running as. */
function isLaunchedAt(run: Run, use: Use): boolean {
  const shells = run.shells.filter((shell) => shell.use === use);
  return shells.length === 1 && shells[0]?.step === use.leftAt;
}

/**
 * Whether `use` is one of exactly two calls of different ids left running under one task name on one connection,
 * each launched at that task's step, where the other holds the task's row, still Desktop's, and its own row is over.
 */
function isSharingTask(run: Run, use: Use): boolean {
  const { leftAt } = use;
  const sharing = run.uses.filter((one) => one.connection === use.connection && one.leftAt === leftAt);
  const other = sharing.find((one) => one !== use);
  if (leftAt === undefined || sharing.length !== 2 || other === undefined || other.callId === use.callId) {
    return false;
  }
  const rows = run.rows.filter((row) => row.use === other);
  const isHeld = rows.some(
    (row) => row.face === "task" && row.toolUseId.startsWith(taskOf(leftAt)) && !row.isToldOver,
  );
  const isOver = rows.filter((row) => row.face === "call").every((row) => row.isToldOver);
  return isHeld && isOver && isLaunchedAt(run, use) && isLaunchedAt(run, other);
}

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
    .map((use) => {
      let subject = UNLISTED;
      if (isSharingTask(run, use)) {
        subject = SHARES_A_TASK;
      }
      return { invariant: "every command that may still run keeps a row Desktop can stop" as const, subject };
    });
}

export { unlisted };
