import { PipeStreamV2Decoder } from "@seatd/protocol/pipe-stream-v2";
import type { CallResult, WorkflowFact } from "@seatd/workflow/plan";
import { decodeReply, turnEvidence } from "./acceptance.policy.ts";
import type { Effect, Graph } from "./graph.types.ts";
import { brief } from "./managed.adapter.ts";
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

function recorded(run: Graph, effect: Effect, fact: WorkflowFact): CallResult {
  const expected = { outcome: fact.outcome, output: fact.output };
  if (!("journal" in fact)) {
    return expected;
  }
  const journal = recordingOf(fact.journal);
  const decoder = new PipeStreamV2Decoder();
  const { frames } = decoder.push(new TextEncoder().encode(journal.ndjson));
  const end = decoder.finish();
  if (end.failure !== undefined || end.hasGap || end.omittedPrefixCount !== 0 || !end.isSealed) {
    throw new Error("unsealed or incomplete journal");
  }
  const observed: Effect = {
    ...effect,
    id: journal.actionId,
    seat: journal.sender,
    source: journal.source,
    generation: journal.generation,
    proof: { prompts: [] },
  };
  const expectedInput = brief(run, observed);
  for (const frame of frames) {
    if (frame.kind === "action" && frame.sender === observed.seat && frame.actionId === observed.id) {
      observed.child = frame.child;
    }
    const reply = turnEvidence(observed, frame, expectedInput);
    if (reply !== undefined) {
      const result = decodeReply(nodeOf(run, fact.node), reply);
      if (digest(result) !== digest(expected)) {
        throw new Error("journal reply disagrees with expected result");
      }
      return result;
    }
  }
  throw new Error("missing session reply");
}

export { recorded };
