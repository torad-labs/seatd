import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { readFrames } from "../adapters/host-files/workflow-files.adapter.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { decodeReply, ReplacedTurn, turnEvidence } from "./acceptance.policy.ts";
import { expire, fail, settle } from "./advance.machine.ts";
import type { Effect, Graph } from "./graph.types.ts";
import { brief } from "./managed.adapter.ts";
import { project, readsFacts } from "./projection.policy.ts";
import { decodeRecovery } from "./resolver.policy.ts";
import { digest, nodeOf } from "./values.policy.ts";

function applyFrame(store: WorkflowStore, run: Graph, effect: Effect, frame: PipeStreamV2Frame): void {
  const at = Date.now();
  if (at >= effect.deadline) {
    expire(run, at);
    return;
  }
  const node = nodeOf(run, effect.node);
  let reply: ReturnType<typeof decodeRecovery>;
  try {
    const event = project(run.plan.translator, frame);
    if (event !== undefined) {
      store.project(run.id, effect.id, event, frame.seq);
    }
    let expected: string | undefined;
    if (frame.kind === "action") {
      expected = brief(run, effect);
    }
    const text = turnEvidence(effect, frame, expected);
    if (text === undefined) {
      return;
    }
    if (effect.recovery) {
      reply = decodeRecovery(run, effect, text);
    } else {
      reply = { result: decodeReply(node, text) };
    }
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    const isReplaced = error instanceof ReplacedTurn;
    fail(run, effect, { at, reason: error.message, isUncertain: !isReplaced, isReplaced });
    return;
  }
  if (!effect.recovery && readsFacts(run.plan, effect.node)) {
    effect.facts = store.events(run.id, effect.id);
  }
  const evidence = digest([effect.id, effect.source, frame, effect.proof, effect.facts]);
  settle(run, effect, { ...reply, at, evidence });
}

function currentEffect(run: Graph, id: string): Effect {
  const effect = run.effects.find((candidate) => candidate.id === id);
  if (effect === undefined) {
    throw new Error("no matching workflow attempt");
  }
  return effect;
}

async function ingest(store: WorkflowStore, id: string, effect: Effect): Promise<void> {
  const { source, journal } = effect;
  if (source === undefined || journal === undefined) {
    throw new Error("missing bound journal");
  }
  const cursor = store.cursor(id, source);
  const batch = await readFrames(journal, cursor.offset);
  for (const { frame, offset } of batch) {
    if (frame.source !== source) {
      throw new Error("inconsistent launch identity");
    }
    store.ingest(id, frame, {
      offset,
      apply: (run: Graph) => {
        const target = currentEffect(run, effect.id);
        if (target.state === "actuated") {
          applyFrame(store, run, target, frame);
        }
      },
    });
  }
}

export { currentEffect, ingest };
