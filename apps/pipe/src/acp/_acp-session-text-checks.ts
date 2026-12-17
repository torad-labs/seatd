import { drawnTextOf, framesOf, type Trace } from "./_acp-model-trace.ts";
import type { Violation } from "./_acp-session-invariants.ts";

/*
 * What `agy` says reaches Desktop: each text chunk `agy` streams is drawn as one `content_block_delta` carrying
 * exactly that text, once, in the order `agy` said them, in a Desktop turn or one `agy` began itself. A text `agy`
 * says while no turn is open is held until something shows `agy` at work, at the latest the session's end
 * (`acp-wakeup-held-acp.service.ts`), so a text not drawn yet is owed only by the end; drawn twice or out of order
 * is wrong at any moment.
 */

/** Every text `agy` streamed, drawn once each, in the order `agy` said them; by the end, every one of them. */
function textViolations(trace: Trace, isEnd: boolean): readonly Violation[] {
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
  if (isEnd && said.some((text) => !drawn.includes(text))) {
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

export { textViolations };
