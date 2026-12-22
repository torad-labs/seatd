import { PipeStreamV2Decoder } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import type { CallResult, ObserveNode, Output, WorkflowFact } from "@seatd/workflow/plan";
import { decodeReply, turnEvidence } from "./acceptance.policy.ts";
import type { Effect, Graph } from "./graph.types.ts";
import { brief } from "./managed.adapter.ts";
import { project, readsFacts } from "./projection.policy.ts";
import { derivedAt, translateRecording } from "./translate.service.ts";
import { digest, nodeOf } from "./values.policy.ts";

interface Recording {
  source: string;
  sender: string;
  actionId: string;
  generation: number;
  ndjson: string;
  steers: readonly { readonly id: string; readonly text: string }[];
}

function steersOf(value: object): Recording["steers"] {
  if (!("steers" in value)) {
    return [];
  }
  if (!Array.isArray(value.steers)) {
    throw new Error("expected the steers of a recording");
  }
  return value.steers.map((entry: unknown) => {
    if (
      entry === null ||
      typeof entry !== "object" ||
      !("id" in entry && typeof entry.id === "string") ||
      !("text" in entry && typeof entry.text === "string")
    ) {
      throw new Error("a recorded steer needs its id and its text");
    }
    return { id: entry.id, text: entry.text };
  });
}

function recordingOf(value: unknown): Recording {
  if (
    value === null ||
    typeof value !== "object" ||
    !("source" in value && typeof value.source === "string") ||
    !("sender" in value && typeof value.sender === "string") ||
    !("actionId" in value && typeof value.actionId === "string") ||
    !("generation" in value && typeof value.generation === "number") ||
    !("ndjson" in value && typeof value.ndjson === "string")
  ) {
    throw new Error("expected a bound journal recording");
  }
  return {
    source: value.source,
    sender: value.sender,
    actionId: value.actionId,
    generation: value.generation,
    ndjson: value.ndjson,
    steers: steersOf(value),
  };
}

function complete(ndjson: string): readonly PipeStreamV2Frame[] {
  const decoder = new PipeStreamV2Decoder();
  const { frames } = decoder.push(new TextEncoder().encode(ndjson));
  const end = decoder.finish();
  if (end.failure !== undefined || end.hasGap || end.omittedPrefixCount !== 0 || !end.isSealed) {
    throw new Error("unsealed or incomplete journal");
  }
  return frames;
}

function observation(run: Graph, effect: Effect, node: ObserveNode, fact: WorkflowFact): CallResult {
  const ndjson = fact.observation?.ndjson;
  if (typeof ndjson !== "string") {
    throw new Error("expected an observation journal");
  }
  const previous = run.effects.findLast((e) => e.node === effect.node && e.receipt !== undefined);
  const start = previous?.receipt?.output.seq ?? node.after;
  if (typeof start !== "number") {
    throw new Error("invalid previous observation");
  }
  const frames = complete(ndjson);
  if (frames[0]?.source !== node.source) {
    throw new Error("wrong observation source");
  }
  const events: Output[] = [];
  const derived = translateRecording(run.plan.translator, frames);
  let event: Output | undefined;
  for (const [index, frame] of frames.entries()) {
    if (frame.seq > start && event === undefined) {
      const raw = project(run.plan.translator, frame, node);
      const heard = [raw ?? [], derivedAt(derived, index)].flat();
      events.push(...heard);
      event = heard.find((entry) => entry.fact === node.fact);
    }
  }
  if (event === undefined || digest(event) !== digest(fact.output) || fact.outcome !== "accepted") {
    throw new Error("observation differs from recorded fact");
  }
  effect.facts = events;
  return { outcome: "accepted", output: event };
}

/** The step as it stood while the recorded session ran it: the same brief and steers, nothing yet proven. */
function replayed(effect: Effect, journal: Recording): Effect {
  return {
    ...effect,
    id: journal.actionId,
    seat: journal.sender,
    source: journal.source,
    generation: journal.generation,
    proof: {
      prompts: [],
      steers: journal.steers.map((entry) => ({ ...entry, actor: { kind: "host" } })),
    },
  };
}

function replay(run: Graph, effect: Effect, journal: Recording): { reply: string; events: Output[] } {
  const frames = complete(journal.ndjson);
  const observed = replayed(effect, journal);
  const expectedInput = brief(run, observed);
  const events: Output[] = [];
  const derived = translateRecording(run.plan.translator, frames);
  for (const [index, frame] of frames.entries()) {
    events.push(...[project(run.plan.translator, frame) ?? [], derivedAt(derived, index)].flat());
    if (frame.kind === "action" && frame.sender === observed.seat && frame.actionId === observed.id) {
      observed.child = frame.child;
    }
    const reply = turnEvidence(observed, frame, expectedInput);
    if (reply !== undefined) {
      return { reply, events };
    }
  }
  throw new Error("missing session reply");
}

function recorded(run: Graph, effect: Effect, fact: WorkflowFact): CallResult {
  const node = nodeOf(run, effect.node);
  if (node.kind === "observe") {
    return observation(run, effect, node, fact);
  }
  const expected = { outcome: fact.outcome, output: fact.output };
  if (!("journal" in fact)) {
    if (readsFacts(run.plan, effect.node)) {
      throw new Error("pipe facts require a journal");
    }
    return expected;
  }
  const { reply, events } = replay(run, effect, recordingOf(fact.journal));
  const result = decodeReply(nodeOf(run, fact.node), reply);
  if (digest(result) !== digest(expected)) {
    throw new Error("journal reply disagrees with expected result");
  }
  effect.facts = events;
  return result;
}

export { recorded };
