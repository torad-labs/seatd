import type { ObserveNode } from "@seatd/workflow/plan";
import { observedFrames } from "../adapters/host-files/observation.adapter.ts";
import type { Captured } from "../adapters/host-files/workflow-files.adapter.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { expire, fail, settle } from "./advance.machine.ts";
import type { Effect, Graph } from "./graph.types.ts";
import { currentEffect } from "./ingress.service.ts";
import { breakWords, isBreak, project, readsFacts } from "./projection.policy.ts";
import { digest } from "./values.policy.ts";

interface Reader {
  store: WorkflowStore;
  id: string;
  effect: Effect;
  node: ObserveNode;
}

function acceptFrame(reader: Reader, run: Graph, captured: Captured): boolean {
  const { node, store } = reader;
  const { frame } = captured;
  const effect = currentEffect(run, reader.effect.id);
  const at = Date.now();
  if (isBreak(frame)) {
    throw new Error(`observation incomplete or closed before the requested fact (${breakWords(frame)})`);
  }
  if (frame.seq <= node.after) {
    return false;
  }
  const event = project(run.plan.translator, frame, node);
  if (event === undefined) {
    return false;
  }
  store.project(run.id, effect.id, event, frame.seq);
  if (event.fact !== node.fact) {
    return false;
  }
  if (readsFacts(run.plan, effect.node)) {
    // A retry continues the same activation's cursor, not a fresh session.
    // Include the prefix consumed before a deadline, but not previous loop iterations.
    effect.facts = run.effects
      .filter((attempt) => attempt.kind === "observe" && attempt.activation === effect.activation)
      .flatMap((attempt) => store.events(run.id, attempt.id));
  }
  settle(run, effect, {
    result: { outcome: "accepted", output: event },
    evidence: digest([effect.binding, frame, effect.facts]),
    at,
  });
  return true;
}

function observe(reader: Reader): void {
  const { store, id, effect, node } = reader;
  // Disjoint from wire source IDs. Parallel waits must each see the same
  // prefix, while a loop through this node must consume the next match.
  const key = JSON.stringify([node.source, effect.node]);
  const cursor = store.cursor(id, key);
  try {
    const { binding, frames } = observedFrames(node, cursor.offset);
    if (effect.binding === undefined) {
      store.update(id, (run) => {
        const target = currentEffect(run, effect.id);
        if (
          run.effects.some((e) => e.node === effect.node && e.binding !== undefined && e.binding !== binding)
        ) {
          throw new Error("observation registration changed");
        }
        target.source = node.source;
        target.binding = binding;
      });
    } else if (binding !== effect.binding) {
      throw new Error("observation registration changed");
    }
    for (const captured of frames) {
      // Expiry must not consume the next frame on behalf of a retry.
      const now = Date.now();
      if (now >= effect.deadline) {
        store.update(id, (run) => expire(run, now));
        return;
      }
      if (captured.frame.source !== node.source) {
        throw new Error("wrong observation source");
      }
      let done = false;
      store.ingest(id, captured.frame, {
        reader: key,
        offset: captured.offset,
        apply(run: Graph): void {
          done = acceptFrame(reader, run, captured);
        },
      });
      if (done) {
        return;
      }
    }
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    store.update(id, (run) => {
      const target = currentEffect(run, effect.id);
      if (target.state !== "fenced") {
        throw error;
      }
      fail(run, target, { at: Date.now(), isUncertain: false, reason: error.message });
    });
  }
}

export { observe };
