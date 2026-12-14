import type { JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * Pure parser for `SYSTEM_MESSAGE` (`[Message]`) wakeup lines in `agy`'s `transcript.jsonl`: classifies
 * terminal `Task id "..."` outcomes (`finished`, `failed`, `was canceled` with result or empty `.`), keeps
 * `NotificationTimeoutSeconds` still-running nudges and recurring cron iterations as `"running"`, and
 * completes one-shot `schedule` timer prompts and subagent messages.
 */

const SUMMARY_LIMIT = 140;
const SENDER_PATTERN = /\[Message\][^\n]*?\bsender=(?<sender>[^\s]+)/u;
const TASK_FINISHED_PATTERN = /^Task id "(?<taskId>[^"]+)" finished(?: with result:|\.)/u;
const TASK_FAILED_PATTERN = /^Task id "(?<taskId>[^"]+)" failed(?: with result:|\.)/u;
const TASK_CANCELED_PATTERN = /^Task id "(?<taskId>[^"]+)" was cancell?ed(?: with result:|\.)/u;
const TASK_STILL_RUNNING_PATTERN = /^Background (?:command|workflow) is still running after \d+s:/u;
const CRON_ITERATION_PATTERN = /\(iteration \d+\)\s*(?:<\/SYSTEM_MESSAGE>\s*)?$/u;
const EXIT_CODE_PATTERN = /Command exited with code (?<exitCode>\d+)/u;
// agy can truncate the nested status before its closing brace. The CLI writes the match first.
const WAIT_RESULT =
  /Command output:\s*[^\n{]*\{"ok":true,"command":"wait","result":\{"seat":"(?<seat>[\w.:-]+)","matched":"(?<state>idle|working|waiting|dead)"/u;
const MESSAGE_ERROR_STATUS_PATTERN = /\[Message\][^\n]*?\bstatus=(?:FAILED|ERROR)\b/iu;
const SUBAGENT_ERROR_PATTERN =
  /^(?:error:|failed:|encountered error in step execution\b|subagent\b[^\n]*?\b(?:failed|errored|crashed|terminated with error)\b)/iu;

function clipText(text: string): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed.length <= SUMMARY_LIMIT) {
    return collapsed;
  }
  return `${collapsed.slice(0, SUMMARY_LIMIT - 1)}…`;
}

function isRunningTaskNudge(
  sender: string | undefined,
  finishedTaskId: string | undefined,
  trimmedSummary: string,
): boolean {
  if (finishedTaskId !== undefined || sender?.includes("/task-") !== true) {
    return false;
  }
  return TASK_STILL_RUNNING_PATTERN.test(trimmedSummary) || CRON_ITERATION_PATTERN.test(trimmedSummary);
}

function wakeupStatusOf(input: {
  readonly content: string;
  readonly trimmedSummary: string;
  readonly sender: string | undefined;
  readonly finishedTaskId: string | undefined;
  readonly failedTaskId: string | undefined;
  readonly canceledTaskId: string | undefined;
}): "completed" | "failed" | "stopped" | "running" {
  if (input.canceledTaskId !== undefined) {
    return "stopped";
  }
  if (input.failedTaskId !== undefined) {
    return "failed";
  }
  if (isRunningTaskNudge(input.sender, input.finishedTaskId, input.trimmedSummary)) {
    return "running";
  }
  let exitMatch: string | undefined;
  if (input.finishedTaskId !== undefined) {
    exitMatch = EXIT_CODE_PATTERN.exec(input.trimmedSummary)?.groups?.exitCode;
  }
  const hasError =
    (exitMatch !== undefined && Number(exitMatch) !== 0) ||
    MESSAGE_ERROR_STATUS_PATTERN.test(input.content) ||
    SUBAGENT_ERROR_PATTERN.test(input.trimmedSummary);
  if (hasError) {
    return "failed";
  }
  return "completed";
}

function parseSystemMessage(record: JsonRecord): WakeupTranscriptStep | undefined {
  const content = stringField(record, "content") ?? "";
  if (!content.includes("[Message]")) {
    return undefined;
  }
  const sender = SENDER_PATTERN.exec(content)?.groups?.sender;
  const contentIdx = content.indexOf("content=");
  let summarySource = content;
  if (contentIdx !== -1) {
    summarySource = content.slice(contentIdx + "content=".length);
  }
  const trimmedSummary = summarySource.trim();
  const finishedTaskId = TASK_FINISHED_PATTERN.exec(trimmedSummary)?.groups?.taskId;
  const failedTaskId = TASK_FAILED_PATTERN.exec(trimmedSummary)?.groups?.taskId;
  const canceledTaskId = TASK_CANCELED_PATTERN.exec(trimmedSummary)?.groups?.taskId;
  const status = wakeupStatusOf({
    content,
    trimmedSummary,
    sender,
    finishedTaskId,
    failedTaskId,
    canceledTaskId,
  });
  let summary = summarySource;
  if (finishedTaskId !== undefined && status === "completed") {
    const match = WAIT_RESULT.exec(trimmedSummary)?.groups;
    if (match !== undefined) {
      summary = `${match.seat} reached ${match.state}`;
    }
  }
  return {
    kind: "wakeup_message",
    sender,
    taskId: finishedTaskId ?? failedTaskId ?? canceledTaskId,
    status,
    summary: clipText(summary),
  };
}

export { parseSystemMessage };
