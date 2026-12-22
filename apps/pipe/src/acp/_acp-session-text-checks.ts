import { drawnTextOf, framesOf, type Trace } from "./_acp-model-trace.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * What `agy` says reaches Desktop: each text chunk `agy` streams is drawn as one `content_block_delta` carrying
 * exactly that text, once, in the order `agy` said them, in a Desktop turn or one `agy` began itself.
 */

/** Every text `agy` streamed, drawn once each, in the order `agy` said them. */
function textViolations(trace: Trace): readonly Violation[] {
  const said: string[] = [];
  for (const event of trace) {
    if (event.kind === "said") {
      said.push(event.text);
    }
  }
  const saidSet = new Set(said);
  const drawn = framesOf(trace)
    .map(drawnTextOf)
    .filter((text): text is string => text !== undefined && saidSet.has(text));
  const invariant = "every text agy streams reaches Desktop once, in order";
  if (said.some((text) => !drawn.includes(text))) {
    return [
      { invariant, subject: "a text Desktop never saw", about: said.find((text) => !drawn.includes(text)) },
    ];
  }
  if (drawn.length > said.length) {
    return [
      { invariant, subject: "a text drawn twice", about: drawn.find((text, at) => drawn.indexOf(text) < at) },
    ];
  }
  if (drawn.some((text, index) => said[index] !== text)) {
    return [
      { invariant, subject: "texts drawn out of order", about: drawn.find((text, at) => said[at] !== text) },
    ];
  }
  return [];
}

/** The stream events that end a block or an utterance: what they end was drawn before them. */
const ENDING_EVENTS: ReadonlySet<string> = new Set(["content_block_stop", "message_delta", "message_stop"]);

/** The id of the utterance a `message_start` stream event opens. */
function openedUtteranceOf(line: JsonRecord): string | undefined {
  const event = recordField(line, "event");
  if (line.type !== "stream_event" || stringField(event, "type") !== "message_start") {
    return undefined;
  }
  return stringField(recordField(event, "message"), "id");
}

/**
 * Whether this frame only completes what Desktop was already drawn: a stream event ending a block or an utterance, or
 * the `assistant` message holding the whole of the utterance `open`, the id of the one still streaming.
 */
function isCompletionFrame(line: JsonRecord, open: string | undefined): boolean {
  if (line.type === "assistant") {
    return open !== undefined && stringField(recordField(line, "message"), "id") === open;
  }
  return (
    line.type === "stream_event" && ENDING_EVENTS.has(stringField(recordField(line, "event"), "type") ?? "")
  );
}

export { isCompletionFrame, openedUtteranceOf, textViolations };
