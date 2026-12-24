import { drawnTextOf, framesOf, resultOf, type Trace } from "./_acp-model-trace.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * What `agy` says reaches Desktop: each text chunk `agy` streams is drawn as one `content_block_delta` carrying
 * exactly that text, once, in the order `agy` said them, in a Desktop turn or one `agy` began itself. Each message it is
 * drawn in is ended for Desktop, though `agy` be lost before it is done.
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

/** The utterance a `message_start` stream event opens; `false` marks the `assistant` completion that ends it. */
function utteranceOf(line: JsonRecord): boolean | undefined {
  if (line.type === "assistant") {
    return false;
  }
  if (line.type === "stream_event" && stringField(recordField(line, "event"), "type") === "message_start") {
    return true;
  }
  return undefined;
}

/** Each message still open as the next one began, or as a turn's result came. */
function openMessageViolations(trace: Trace): readonly Violation[] {
  const found: Violation[] = [];
  let isOpen = false;
  for (const line of framesOf(trace)) {
    const begins = utteranceOf(line);
    if (isOpen && (begins === true || resultOf(line) !== undefined)) {
      found.push({
        invariant: "every message Desktop is shown ends before the next begins, and before its turn's result",
        subject: "a message with no end",
      });
      isOpen = false;
    }
    isOpen = begins ?? isOpen;
  }
  return found;
}

export { openMessageViolations, textViolations, utteranceOf };
