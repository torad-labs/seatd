import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { Observation, SentMessage } from "./check-timeline.types.ts";

/*
 * What a late message was waiting behind: everything still open at the moment its bound ran out, read from the run's
 * timeline. A Desktop control request not yet answered, a prompt the agent was given and has not answered, an agent
 * command not yet reported finished, and a turn Desktop has had no result for. Nothing here is inferred from what
 * should have happened; each item is a request or a start with no answer or end recorded before that moment.
 */

const MS_PER_SECOND = 1000;
const ENDED_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

function seconds(milliseconds: number): string {
  return `${(milliseconds / MS_PER_SECOND).toFixed(1)} s`;
}

function upTo(timeline: readonly Observation[], at: number): readonly Observation[] {
  return timeline.filter((seen) => seen.at <= at);
}

/** Desktop's control requests that had no response by then. */
function unansweredRequests(seen: readonly Observation[], at: number): readonly string[] {
  const answered = new Set(
    seen
      .filter((line) => line.source === "desktopOut" && line.record.type === "control_response")
      .map((line) => stringField(recordField(line.record, "response"), "request_id")),
  );
  return seen
    .filter((line) => line.source === "desktopIn" && line.record.type === "control_request")
    .filter((line) => !answered.has(stringField(line.record, "request_id")))
    .map((line) => {
      const subtype = stringField(recordField(line.record, "request"), "subtype") ?? "control";
      return `Desktop's ${subtype} request, unanswered for ${seconds(at - line.at)}`;
    });
}

function promptLabel(record: JsonRecord, messages: readonly SentMessage[]): string {
  const said = JSON.stringify(record);
  const message = messages.find((sent) => said.includes(sent.marker));
  if (message === undefined) {
    return "a prompt of the translator's own";
  }
  return `the prompt for ${message.label}`;
}

/** Prompts the translator gave the agent that the agent had not answered by then. */
function unansweredPrompts(
  seen: readonly Observation[],
  input: { readonly at: number; readonly messages: readonly SentMessage[] },
): readonly string[] {
  const answered = new Set(
    seen
      .filter((line) => line.source === "fromAgent" && line.record.method === undefined)
      .map((line) => JSON.stringify(line.record.id)),
  );
  return seen
    .filter((line) => line.source === "toAgent" && line.record.method === "session/prompt")
    .filter((line) => !answered.has(JSON.stringify(line.record.id)))
    .map(
      (line) =>
        `${promptLabel(line.record, input.messages)}, given to the agent ${seconds(input.at - line.at)} before and not answered`,
    );
}

/** Commands the agent said it started and had not said ended by then. */
function runningCommands(seen: readonly Observation[], at: number): readonly string[] {
  const started = new Map<string, { title: string; at: number }>();
  for (const line of seen.filter((entry) => entry.source === "fromAgent")) {
    const update = recordField(recordField(line.record, "params"), "update");
    const id = stringField(update, "toolCallId");
    const kind = stringField(update, "sessionUpdate");
    const status = stringField(update, "status") ?? "";
    if (id !== undefined && kind === "tool_call") {
      started.set(id, { title: stringField(update, "title") ?? "a command", at: line.at });
    }
    if (id !== undefined && ENDED_STATUSES.has(status)) {
      started.delete(id);
    }
  }
  return [...started.values()].map(
    (command) => `the agent's ${JSON.stringify(command.title)}, running for ${seconds(at - command.at)}`,
  );
}

/** The turn Desktop was still waiting on a result for, when its last message came after its last result. */
function openTurn(seen: readonly Observation[], at: number): readonly string[] {
  const lastSent = seen.findLast((line) => line.source === "desktopIn" && line.record.type === "user");
  const lastResult = seen.findLast((line) => line.source === "desktopOut" && line.record.type === "result");
  if (lastSent === undefined || (lastResult !== undefined && lastResult.at >= lastSent.at)) {
    return [];
  }
  let since = seen.find((line) => line.source === "desktopIn" && line.record.type === "user");
  if (lastResult !== undefined) {
    since = seen.find(
      (line) => line.source === "desktopIn" && line.record.type === "user" && line.at > lastResult.at,
    );
  }
  return [`a turn Desktop has had no result for in ${seconds(at - (since ?? lastSent).at)}`];
}

/** Everything still open at `at`, the most telling first: requests, then prompts, then commands, then the turn. */
function waitingBehind(
  timeline: readonly Observation[],
  input: { readonly at: number; readonly messages: readonly SentMessage[] },
): readonly string[] {
  const seen = upTo(timeline, input.at);
  return [
    ...unansweredRequests(seen, input.at),
    ...unansweredPrompts(seen, input),
    ...runningCommands(seen, input.at),
    ...openTurn(seen, input.at),
  ];
}

export { seconds, waitingBehind };
