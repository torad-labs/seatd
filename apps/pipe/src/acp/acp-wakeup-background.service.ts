import type { WakeupTranscriptStep } from "./acp.types.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { noteTaskBegan, type TaskReports } from "./acp-wakeup-reports.service.ts";
import { registerBackgroundTask } from "./acp-wakeup-state.service.ts";

/*
 * A transcript result that says a command went to the background, as the wakeup coordinator reads it
 * (`acp-wakeup.service.ts`). The task gets its row, named by the call it came from when that call is known
 * (`acp-turn-external-tasks.service.ts`), and the report ledger is told the task began and what `agy` said it is
 * (`acp-wakeup-reports.service.ts`), so an end read before the task was known is drawn now.
 */

type ToolResultStep = Extract<WakeupTranscriptStep, { readonly kind: "tool_result" }>;

/** A result that may say a task went to the background, and the open call that task came from, when one is known. */
interface BackgroundedResult {
  readonly step: ToolResultStep;
  /** The call whose card names the task: its description and command are what the task's row shows. */
  readonly origin?: string | undefined;
}

/** Shows the task a result says went to the background, and tells the reports what `agy` said the task is. */
function noteBackgroundTask(reports: TaskReports, live: LiveSession, result: BackgroundedResult): void {
  const { step, origin } = result;
  registerBackgroundTask(live, step, origin);
  if (step.status === "RUNNING" && step.backgroundTaskId !== undefined) {
    noteTaskBegan(reports, live.drawer, {
      name: step.backgroundTaskId,
      description: step.backgroundDescription,
    });
  }
}

export type { ToolResultStep };
export { noteBackgroundTask };
