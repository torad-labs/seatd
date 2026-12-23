import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import type { Output } from "@seatd/workflow/plan";
import { acknowledge } from "../adapters/host-files/pipe-cursor.adapter.ts";
import { readFrames } from "../adapters/host-files/workflow-files.adapter.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { decodeReply, ReplacedTurn, turnEvidence } from "./acceptance.policy.ts";
import { expire, fail, settle } from "./advance.machine.ts";
import type { Effect, Graph } from "./graph.types.ts";
import { brief } from "./managed.adapter.ts";
import { project, readsFacts } from "./projection.policy.ts";
import { decodeRecovery } from "./resolver.policy.ts";
import { type Translated, translate } from "./translate.service.ts";
import { digest, nodeOf } from "./values.policy.ts";

function applyFrame(
  store: WorkflowStore,
  run: Graph,
  effect: Effect,
  read: { readonly frame: PipeStreamV2Frame; readonly events: readonly Output[] },
): void {
  const { frame, events } = read;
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
    store.derive(run.id, effect.id, { events, seq: frame.seq });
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

interface Ingress {
  readonly store: WorkflowStore;
  readonly id: string;
  readonly effect: Effect;
  readonly root: string;
  readonly signal: AbortSignal;
}

async function translated(
  ingress: Ingress,
  frames: readonly PipeStreamV2Frame[],
): Promise<readonly Translated[]> {
  const { store, id, effect, root, signal } = ingress;
  const { translator } = store.read(id).plan;
  const state = store.translatorState(id, effect.source ?? "");
  return await translate(translator, { state, frames }, { root, signal, deadline: effect.deadline });
}

/**
 * Commits what the session's journal has gained, frame by frame, and tells the pipe how far this run has read. Says
 * whether it had gained anything.
 */
async function ingest(ingress: Ingress): Promise<boolean> {
  const { store, id, effect } = ingress;
  const { source, journal } = effect;
  if (source === undefined || journal === undefined) {
    throw new Error("missing bound journal");
  }
  const cursor = store.cursor(id, source);
  const read = await readFrames(journal, cursor.offset);
  if (read.some(({ frame }) => frame.source !== source)) {
    throw new Error("inconsistent launch identity");
  }
  let steps: readonly Translated[];
  try {
    steps = await translated(
      ingress,
      read.map(({ frame }) => frame),
    );
  } catch (error) {
    failTranslation(ingress, error);
    return true;
  }
  const batch = read.slice(0, steps.length);
  for (const [index, { frame, offset }] of batch.entries()) {
    const { state, events = [] } = steps[index] ?? {};
    store.ingest(id, frame, {
      offset,
      ...(state !== undefined && { state }),
      apply: (run: Graph) => {
        const target = currentEffect(run, effect.id);
        if (target.state === "actuated") {
          applyFrame(store, run, target, { frame, events });
        }
      },
    });
  }
  const last = batch.at(-1);
  if (last !== undefined) {
    await acknowledge(journal, { consumer: `workflow:${id}`, seq: last.frame.seq });
  }
  return read.length > 0;
}

/** The session did nothing wrong, so its reply may still be good: a person or the resolver decides. */
function failTranslation({ store, id, effect, signal }: Ingress, error: unknown): void {
  if (!(error instanceof Error) || signal.aborted) {
    throw error;
  }
  store.update(id, (run) => {
    const target = currentEffect(run, effect.id);
    if (target.state === "actuated") {
      const reason = `workflow translator failed: ${error.message}`;
      fail(run, target, { at: Date.now(), reason, isUncertain: true });
    }
  });
}

export type { Ingress };
export { currentEffect, ingest };
