import { recordField, stringField } from "../acp/acp-json.policy.ts";
import { stepsOf, stepsRunningAt } from "./check-steps.policy.ts";
import type { Observation, SentMessage } from "./check-timeline.types.ts";

/*
 * What a late message was waiting behind: everything still open at the moment its bound ran out, read from the run's
 * timeline. A Desktop control request not yet answered, a message the agent was given and has not read, an agent
 * step not yet ended, and a turn Desktop has had no result for. Nothing here is inferred from what
 * should have happened; each item is a request or a start with no answer or end recorded before that moment.
 */

const MS_PER_SECOND = 1000;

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

/** Messages the translator gave the agent whose latest word, by then, was still that it had been given them. */
function unreadMessages(
  seen: readonly Observation[],
  input: { readonly at: number; readonly messages: readonly SentMessage[] },
): readonly string[] {
  return input.messages.flatMap((message) => {
    const latest = seen.findLast(
      (line) =>
        line.source === "driver" && line.record.kind === "input" && line.record.input === message.uuid,
    );
    if (latest?.record.status !== "dispatched") {
      return [];
    }
    return [`${message.label}, given to the agent ${seconds(input.at - latest.at)} before and not read`];
  });
}

/** Steps the agent had started and not ended by then. */
function runningSteps(seen: readonly Observation[], at: number): readonly string[] {
  return stepsRunningAt(stepsOf(seen), at).map(
    (step) => `the agent's ${JSON.stringify(step.title)}, running for ${seconds(at - step.startAt)}`,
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

/** Everything still open at `at`, the most telling first: requests, then messages, then steps, then the turn. */
function waitingBehind(
  timeline: readonly Observation[],
  input: { readonly at: number; readonly messages: readonly SentMessage[] },
): readonly string[] {
  const seen = upTo(timeline, input.at);
  return [
    ...unansweredRequests(seen, input.at),
    ...unreadMessages(seen, input),
    ...runningSteps(seen, input.at),
    ...openTurn(seen, input.at),
  ];
}

export { seconds, waitingBehind };
