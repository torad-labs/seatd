import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { expire, fail, fence, settle } from "./advance.machine.ts";
import { invoke, NeverRan } from "./artifact.adapter.ts";
import { bundleOf } from "./capacity.policy.ts";
import { ManagedDispatch, validate } from "./dispatch.service.ts";
import type { Effect, Graph } from "./graph.types.ts";
import { currentEffect, type Ingress } from "./ingress.service.ts";
import { observe } from "./observe.service.ts";
import { retiringOwner } from "./resolver.policy.ts";
import { failureOf, RunningSessions } from "./running-sessions.service.ts";
import { digest, nodeOf } from "./values.policy.ts";

const CONCURRENCY = 16;

function pending(effect: Effect): boolean {
  return (
    effect.cleanup === "required" ||
    effect.state === "intended" ||
    effect.state === "fenced" ||
    effect.state === "actuated"
  );
}

/** Whether what failed for `effect` is still to be done for it. A step whose time ran out meanwhile fails of that. */
function isStanding(effect: Effect, current: Effect): boolean {
  return (
    pending(current) &&
    current.cleanup === effect.cleanup &&
    (current.cleanup === "required" || Date.now() < current.deadline)
  );
}

class Coordinator {
  readonly store: WorkflowStore;
  readonly root: string;
  readonly managed: ManagedDispatch;
  readonly inFlight = new Map<string, AbortController>();
  readonly tasks = new Set<Promise<void>>();
  nextRun = 0;
  readonly turns = new Map<string, number>();
  readonly sessions: RunningSessions;
  isStopped: boolean;
  constructor(store: WorkflowStore, root: string, quietMs?: number) {
    this.isStopped = false;
    this.sessions = new RunningSessions(store, root, quietMs);
    this.managed = new ManagedDispatch(store, root);
    this.root = root;
    this.store = store;
  }

  tick(): void {
    if (this.isStopped) {
      return;
    }
    const runs = this.store.scheduled();
    const active = new Set(runs);
    // Also deliver cancellations committed while an artifact host was running.
    for (const id of this.turns.keys()) {
      if (!active.has(id)) {
        this.wake(id);
        this.turns.delete(id);
      }
    }
    if (runs.length === 0) {
      return;
    }
    // Rotate even when every run is waiting for an external receipt: a
    // successful database write is not a prerequisite for a fair turn.
    const first = this.nextRun % runs.length;
    this.nextRun = first + 1;
    for (const id of [...runs.slice(first), ...runs.slice(0, first)]) {
      this.wake(id);
    }
  }

  wake(id: string): void {
    let run = this.store.read(id);
    const now = Date.now();
    if (
      run.status === "running" &&
      run.activations.some(
        (step) =>
          step.deadline !== null && step.deadline <= now && !["cancelled", "accepted"].includes(step.phase),
      )
    ) {
      run = this.store.update(id, (graph) => expire(graph, now));
    }
    if (
      run.effects.some((e) => e.session !== undefined && e.state === "intended" && e.bundle === undefined)
    ) {
      run = this.store.update(id, bundleOf);
    }
    for (const effect of run.effects) {
      if (effect.state !== "actuated") {
        this.sessions.forget(effect.id);
      }
      if (effect.state === "uncertain" || effect.state === "revoked") {
        this.inFlight.get(effect.id)?.abort();
      }
    }
    const retiring = new Set(run.effects.filter((e) => e.cleanup === "required").map((e) => e.session));
    const available = run.effects.filter(
      (effect) =>
        pending(effect) &&
        !retiringOwner(run, effect) &&
        !this.inFlight.has(effect.id) &&
        (effect.cleanup === "required" || effect.session === undefined || !retiring.has(effect.session)),
    );
    const turn = this.turns.get(id) ?? 0;
    const next = available[turn % available.length];
    if (next !== undefined && this.inFlight.size < CONCURRENCY) {
      this.turns.set(id, turn + 1);
      this.schedule(id, next);
    }
  }

  schedule(id: string, effect: Effect): void {
    const controller = new AbortController();
    this.inFlight.set(effect.id, controller);
    const task = this.attempt(id, effect, controller.signal).finally(() => {
      this.inFlight.delete(effect.id);
      this.tasks.delete(task);
    });
    this.tasks.add(task);
  }

  /** Goes on with the effect, and keeps with it what stood in the way until nothing does. */
  async attempt(id: string, effect: Effect, signal: AbortSignal): Promise<void> {
    let fault: string | undefined;
    try {
      await this.drive(id, effect, signal);
    } catch (error) {
      fault = failureOf(error);
    }
    const current = currentEffect(this.store.read(id), effect.id);
    if (!signal.aborted && current.fault !== fault && (fault === undefined || isStanding(effect, current))) {
      this.store.update(id, (graph) => {
        currentEffect(graph, effect.id).fault = fault;
      });
    }
  }

  async stop(): Promise<void> {
    this.isStopped = true;
    for (const controller of this.inFlight.values()) {
      controller.abort();
    }
    await Promise.all(this.tasks);
  }

  async drive(id: string, original: Effect, signal: AbortSignal): Promise<void> {
    const now = Date.now();
    if (original.cleanup === "required") {
      await this.managed.release(id, original);
      return;
    }
    if (original.state === "actuated") {
      await this.follow({ store: this.store, id, effect: original, root: this.root, signal });
      return;
    }
    const isNew = original.state === "intended";
    if (isNew) {
      this.store.update(id, (graph) => {
        fence(graph, original.id);
      });
    }
    const run = this.store.read(id);
    const effect = validate(run, original.id);
    if (effect.session !== undefined) {
      await this.managed.dispatch(run, effect);
      return;
    }
    const spec = nodeOf(run, effect.node);
    if (spec.kind === "observe") {
      await observe({ store: this.store, id, effect, node: spec, root: this.root, signal });
      return;
    }
    if (!isNew && spec.kind === "activity" && (spec.effect ?? "reconcile") === "reconcile") {
      this.store.update(id, (graph) =>
        fail(graph, currentEffect(graph, effect.id), {
          at: now,
          reason: "interrupted activity needs reconciliation",
          isUncertain: true,
        }),
      );
      return;
    }
    await this.call(run, effect, { signal, isNew });
  }

  /** Reads on in a running step's journal, then sends what waits to go in. */
  async follow(ingress: Ingress): Promise<void> {
    if (await this.sessions.read(ingress)) {
      await this.managed.answer(ingress.id, ingress.effect.id);
      await this.managed.steer(ingress.id, ingress.effect.id);
    }
  }

  async call(
    run: Graph,
    effect: Effect,
    { signal, isNew }: { readonly signal: AbortSignal; readonly isNew: boolean },
  ): Promise<void> {
    const node = nodeOf(run, effect.node);
    if (node.kind !== "decision" && node.kind !== "activity") {
      throw new Error("no executable artifact");
    }
    try {
      const result = await invoke(
        node,
        { id: effect.invocation ?? effect.id, inputs: effect.inputs, fingerprint: effect.fingerprint },
        { root: this.root, deadline: effect.deadline, signal },
      );
      this.store.update(run.id, (graph) => {
        settle(graph, validate(graph, effect.id), {
          result,
          at: Date.now(),
          evidence: digest([effect.fingerprint, result]),
        });
      });
    } catch (error) {
      this.store.update(run.id, (graph) => {
        const current = currentEffect(graph, effect.id);
        if (current.state === "fenced") {
          fail(graph, current, {
            at: Date.now(),
            reason: failureOf(error),
            // An earlier coordinator may have run what this one could not.
            isUncertain:
              node.kind === "activity" && node.effect !== "read" && !(isNew && error instanceof NeverRan),
          });
        }
      });
    }
  }
}

export { Coordinator };
