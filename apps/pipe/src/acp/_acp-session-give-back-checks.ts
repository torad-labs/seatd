import { isOwnRead, type PromptEnding, type Trace, type TraceEvent } from "./_acp-model-trace.ts";
import type { Violation } from "./_acp-session-invariants.ts";

/*
 * From the person's side: a message is not run once more than the evidence allows. `agy` let go of a message unread
 * when the prompt carrying it ended cancelled or with `agy` gone, before any read of it; the message is then given
 * again. When it was given back to the same `agy`, and that `agy` let go of it unread again with no read of a prompt of
 * its own seen since the first time, nothing says `agy` did not act on it that it had not already said: that `agy` is
 * not given it a third time. Given at every such end, it would run once more each time, which the person cannot take
 * back. An `agy` started in place of one that exited holding it was not given it, and may be, as the opening message
 * of a turn `agy` was lost in is.
 */

const INVARIANT =
  "a message is given again only on new evidence, never to an agy that let it go unread twice";
/** How a prompt ends when `agy` lets go of what it carried: cancelled, by a Stop or by `agy`, or with `agy` gone. */
const LET_GO_ENDINGS: ReadonlySet<PromptEnding> = new Set(["cancelled", "ended"]);

type Given = Extract<TraceEvent, { readonly kind: "prompt" }>;

function carriedBy(given: Given): readonly (string | undefined)[] {
  return [given.message, ...(given.joined ?? [])];
}

/** Where each prompt ended in the trace, and how. */
function endsOf(trace: Trace): ReadonlyMap<number, { readonly at: number; readonly ending: PromptEnding }> {
  const ends = new Map<number, { readonly at: number; readonly ending: PromptEnding }>();
  for (const [at, event] of trace.entries()) {
    if (event.kind === "prompt_end") {
      ends.set(event.prompt, { at, ending: event.ending });
    }
  }
  return ends;
}

/** A message spent on one `agy`: where it was first and second let go unread, and which `agy`. */
interface Spent {
  readonly firstAt: number;
  readonly at: number;
  readonly launch: number;
}

/** Whether `launch` had a read of one of its own prompts in `trace` between `from` and `to`. */
function hasOwnReadIn(
  trace: Trace,
  prompts: readonly Given[],
  range: { readonly launch: number; readonly from: number; readonly to: number },
): boolean {
  const launchOf = new Map(prompts.map((given) => [given.prompt, given.launch]));
  const textOf = new Map(prompts.map((given) => [given.prompt, carriedBy(given)]));
  return trace
    .slice(range.from, range.to)
    .some(
      (event) =>
        event.kind === "read" &&
        event.launch === range.launch &&
        isOwnRead(event, launchOf, (prompt) => textOf.get(prompt) ?? []),
    );
}

/** Each `agy` message `uuid` was spent on, at the end of the second prompt that `agy` let it go unread in. */
function spendsOf(trace: Trace, prompts: readonly Given[], uuid: string): readonly Spent[] {
  const ends = endsOf(trace);
  const letGoAt = (given: Given): number | undefined => {
    const end = ends.get(given.prompt);
    const isReadBefore = trace
      .slice(0, end?.at ?? 0)
      .some((event) => event.kind === "read" && event.prompt === given.prompt);
    if (end === undefined || !LET_GO_ENDINGS.has(end.ending) || isReadBefore) {
      return undefined;
    }
    return end.at;
  };
  const mine = prompts.filter((given) => carriedBy(given).includes(uuid));
  return mine.flatMap((later): Spent[] => {
    const laterAt = letGoAt(later);
    if (laterAt === undefined) {
      return [];
    }
    const earlier = mine.find((first) => {
      const firstAt = letGoAt(first);
      return (
        first.launch === later.launch &&
        first.prompt < later.prompt &&
        firstAt !== undefined &&
        !hasOwnReadIn(trace, prompts, { launch: later.launch, from: firstAt, to: laterAt })
      );
    });
    if (earlier === undefined) {
      return [];
    }
    const firstAt = letGoAt(earlier);
    if (firstAt === undefined) {
      return [];
    }
    return [{ firstAt, at: laterAt, launch: later.launch }];
  });
}

/** Each message given once more to an `agy` it was spent on, with no own read of that `agy`'s before that give. */
function giveBackViolations(trace: Trace): readonly Violation[] {
  const prompts = trace.filter((event): event is Given => event.kind === "prompt");
  const messages = trace.filter((event) => event.kind === "user").map((event) => event.uuid);
  return messages.flatMap((uuid): Violation[] => {
    const isGivenAfter = spendsOf(trace, prompts, uuid).some((spent) =>
      trace.some(
        (event, at) =>
          at > spent.at &&
          event.kind === "prompt" &&
          event.launch === spent.launch &&
          carriedBy(event).includes(uuid) &&
          !hasOwnReadIn(trace, prompts, { launch: spent.launch, from: spent.firstAt, to: at }),
      ),
    );
    if (!isGivenAfter) {
      return [];
    }
    return [
      {
        invariant: INVARIANT,
        subject: "a message given a third time to the agy that let it go unread twice",
        about: uuid,
      },
    ];
  });
}

export { giveBackViolations };
