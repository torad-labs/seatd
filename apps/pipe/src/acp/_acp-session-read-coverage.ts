import { resultOf, type Trace, type TraceEvent } from "./_acp-model-trace.ts";

/*
 * The situations of a steered message's read the generated model must reach (`_acp-session-read-checks.ts`): `agy`
 * reading it at its next step, a Stop and `agy` exiting while it is unread. Each is read from a run's trace and counted
 * by the coverage test with the rest (`_acp-session-model-coverage.ts`).
 */

const READ_SITUATIONS = [
  "a steered message read at agy's next step",
  "a Stop while a steered message is unread",
  "agy exiting while a steered message is unread",
] as const;
type ReadSituation = (typeof READ_SITUATIONS)[number];

interface ReadWalk {
  readonly reached: Set<ReadSituation>;
  opener: string | undefined;
  /** Steered prompts of the open turn `agy` took and has not read, by the launch they were given to. */
  readonly unread: Map<number, number>;
  readonly steered: Set<number>;
}

function onPrompt(walk: ReadWalk, event: Extract<TraceEvent, { readonly kind: "prompt" }>): void {
  if (walk.opener === undefined) {
    walk.opener = event.message;
  } else if (event.message !== walk.opener) {
    walk.unread.set(event.prompt, event.launch);
    walk.steered.add(event.prompt);
  }
}

function onEvent(walk: ReadWalk, event: TraceEvent): void {
  if (event.kind === "prompt") {
    onPrompt(walk, event);
  } else if (event.kind === "prompt_end" && event.ending === "refused") {
    walk.unread.delete(event.prompt);
  } else if (event.kind === "read" && walk.steered.has(event.prompt) && walk.unread.delete(event.prompt)) {
    walk.reached.add("a steered message read at agy's next step");
  } else if (event.kind === "control" && event.request.subtype === "interrupt" && walk.unread.size > 0) {
    walk.reached.add("a Stop while a steered message is unread");
  } else if (event.kind === "exited" && [...walk.unread.values()].includes(event.launch)) {
    walk.reached.add("agy exiting while a steered message is unread");
  } else if (event.kind === "frame" && resultOf(event.line)?.uuid === walk.opener) {
    walk.opener = undefined;
    walk.unread.clear();
  }
}

/** The read situations one run reached. */
function readSituationsOf(trace: Trace): ReadonlySet<ReadSituation> {
  const walk: ReadWalk = { reached: new Set(), opener: undefined, unread: new Map(), steered: new Set() };
  for (const event of trace) {
    onEvent(walk, event);
  }
  return walk.reached;
}

export { READ_SITUATIONS, readSituationsOf };
