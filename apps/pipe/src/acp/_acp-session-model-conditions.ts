import { answeredIdOf, resultOf, type Trace } from "./_acp-model-trace.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * The conditions under which a known violation is the known one, each read from a run's trace for the one request or
 * message the violation is about. The same violation about anything else, or in any other state, still fails.
 */

/**
 * Desktop's Send now on message `uuid` was answered `applied` before `agy` was first given it: the message was waiting,
 * and goes ahead of the messages still waiting, as one sent at priority "now" does.
 */
function isSentNowAhead(trace: Trace, uuid: string | undefined): boolean {
  const ungiven = new Set<number>();
  for (const event of trace) {
    if (event.kind === "prompt_end" && event.isUngiven === true) {
      ungiven.add(event.prompt);
    }
  }
  // Pressed after a prompt `agy` was never given, it still comes before `agy` was first given the message.
  const firstGiven = trace.findIndex(
    (event) => event.kind === "prompt" && event.message === uuid && !ungiven.has(event.prompt),
  );
  let before = trace;
  if (firstGiven >= 0) {
    before = trace.slice(0, firstGiven);
  }
  const asked = new Set<string>();
  for (const event of before) {
    const isSendNow =
      event.kind === "control" &&
      event.request.subtype === "update_queued_message" &&
      event.request.message_uuid === uuid;
    if (isSendNow) {
      asked.add(event.id);
    }
  }
  return before.some(
    (event) =>
      event.kind === "frame" &&
      asked.has(answeredIdOf(event.line) ?? "") &&
      stringField(recordField(recordField(event.line, "response"), "response"), "outcome") === "applied",
  );
}

/**
 * Message `uuid` was given to one `agy` twice, and that `agy`, still there, ended the later prompt before reading it,
 * having read nothing since the turn end that gave the message back: it is given no third time (`givenBack`), and has
 * one result.
 */
function isGivenBackSpent(trace: Trace, uuid: string | undefined): boolean {
  const results = trace.filter((event) => event.kind === "frame" && resultOf(event.line)?.uuid === uuid);
  if (results.length !== 1) {
    return false;
  }
  const gives = trace.flatMap((event, at) => {
    if (event.kind !== "prompt" || uuid === undefined) {
      return [];
    }
    const isJoined = event.joined?.includes(uuid) === true;
    if (event.message !== uuid && !isJoined) {
      return [];
    }
    return [{ at, launch: event.launch, prompt: event.prompt, isJoined }];
  });
  return gives.some((later, index) => {
    const isSecondGive = gives.slice(0, index).some((earlier) => earlier.launch === later.launch);
    const endedAt = trace.findIndex(
      (event) =>
        event.kind === "prompt_end" &&
        event.prompt === later.prompt &&
        event.ending !== "ended" &&
        // Joined to a message `agy` was never given, it was not given either.
        !(later.isJoined && event.isUngiven === true),
    );
    const givenBackAt = trace.slice(0, later.at).findLastIndex((event) => event.kind === "prompt_end");
    return (
      isSecondGive &&
      endedAt !== -1 &&
      !trace
        .slice(givenBackAt, endedAt)
        .some((event) => event.kind === "read" && event.launch === later.launch)
    );
  });
}

export { isGivenBackSpent, isSentNowAhead };
