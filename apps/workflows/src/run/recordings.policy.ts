import { PipeStreamV2Decoder } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import type { CallResult, ObserveNode, Output, WorkflowFact } from "@seatd/workflow/plan";
import { decodeReply, turnEvidence } from "./acceptance.policy.ts";
import type { Effect, Graph } from "./graph.types.ts";
import { brief } from "./managed.adapter.ts";
import { project, readsFacts } from "./projection.policy.ts";
import { digest, nodeOf } from "./values.policy.ts";

interface Recording {
  source: string;
  sender: string;
  actionId: string;
  generation: number;
  ndjson: string;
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
  for (const frame of frames.filter((entry) => entry.seq > start)) {
    const event = project(run.plan.translator, frame, node);
    if (event !== undefined) {
      events.push(event);
      if (event.fact === node.fact) {
        break;
      }
    }
  }
  const event = events.at(-1);
  if (event?.fact !== node.fact || digest(event) !== digest(fact.output) || fact.outcome !== "accepted") {
    throw new Error("observation differs from recorded fact");
  }
  effect.facts = events;
  return { outcome: "accepted", output: event };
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
  const journal = recordingOf(fact.journal);
  const frames = complete(journal.ndjson);
  const observed: Effect = {
    ...effect,
    id: journal.actionId,
    seat: journal.sender,
    source: journal.source,
    generation: journal.generation,
    proof: { prompts: [] },
  };
  const expectedInput = brief(run, observed);
  const events: Output[] = [];
  for (const frame of frames) {
    const event = project(run.plan.translator, frame);
    if (event !== undefined) {
      events.push(event);
    }
    if (frame.kind === "action" && frame.sender === observed.seat && frame.actionId === observed.id) {
      observed.child = frame.child;
    }
    const reply = turnEvidence(observed, frame, expectedInput);
    if (reply !== undefined) {
      const result = decodeReply(nodeOf(run, fact.node), reply);
      if (digest(result) !== digest(expected)) {
        throw new Error("journal reply disagrees with expected result");
      }
      effect.facts = events;
      return result;
    }
  }
  throw new Error("missing session reply");
}

export { recorded };
