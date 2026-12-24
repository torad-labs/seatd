import { expect, test } from "bun:test";
import { openDesktop, told } from "./_desktop-session.ts";
import { makeFact } from "./_translator-test-fixtures.ts";

/* How Desktop's task panel is told that a task ended. */

const TASK = { task: "1:task:k1", kind: "background", parent: "desktop", owner: "desktop" };

const ENDS = [
  { status: "succeeded", said: ["task_notification", "completed"] },
  { status: "failed", said: ["task_notification", "failed"] },
  { status: "stopped", said: ["task_notification", "stopped"] },
  // Nobody knows how it ended, and Desktop has no status that says so.
  { status: "lost", said: ["task_progress", undefined] },
] as const;

test("every terminal task status removes the task once, with no duplicate notification", async () => {
  for (const { status, said } of ENDS) {
    const session = await openDesktop();
    await told(session, [makeFact("s", "taskStarted", { payload: TASK })]);
    const over = makeFact("e", "taskEnded", { payload: { task: TASK.task, status } });
    const [end, running, ...more] = await told(session, [over]);
    expect([end?.subtype, end?.status], status).toEqual([...said]);
    expect(running, status).toMatchObject({ subtype: "background_tasks_changed", tasks: [] });
    expect(more, status).toEqual([]);
    expect(await told(session, [over]), status).toEqual([]);
  }
});
