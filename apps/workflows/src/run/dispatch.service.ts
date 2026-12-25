import { MANAGED_UNKNOWN_BUNDLE, type ManagedLaunch } from "@seatd/protocol/managed-pipes";
import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { fail } from "./advance.machine.ts";
import { membersOf } from "./capacity.policy.ts";
import type { Effect, Graph } from "./graph.types.ts";
import { currentEffect } from "./ingress.service.ts";
import { launched, mismatchReason } from "./launch.service.ts";
import {
  actionOf,
  adopted,
  cleanAttempt,
  command,
  DaemonRefusal,
  matchesTemplate,
  ready,
} from "./managed.adapter.ts";
import { answerId, noteAnswer, pendingAnswer } from "./prompt.policy.ts";
import { noteSteer, pendingSteer } from "./steer.policy.ts";
import { authorize } from "./values.policy.ts";

function validate(run: Graph, id: string): Effect {
  const effect = currentEffect(run, id);
  const activation = run.activations[effect.activation];
  if (
    effect.state !== "fenced" ||
    activation?.phase !== "executing" ||
    activation.attempts !== effect.attempt ||
    effect.deadline <= Date.now()
  ) {
    throw new Error("effect fence expired");
  }
  authorize(run, activation);
  return effect;
}

class ManagedDispatch {
  readonly store: WorkflowStore;
  readonly root: string;

  constructor(store: WorkflowStore, root: string) {
    this.store = store;
    this.root = root;
  }
  async launch(run: Graph, effect: Effect, bundle: string): Promise<void> {
    const { id } = effect;
    const ids = membersOf(run, bundle);
    const reservation = await command(this.root, { op: "reserve", bundle, ids });
    if (reservation.released) {
      throw new Error("workflow reservation was released");
    }
    validate(this.store.read(run.id), id);
    const receipt = await launched(this, run, effect);
    if (receipt === undefined) {
      return;
    }
    this.store.update(run.id, (graph) => {
      const target = currentEffect(graph, id);
      target.isLaunched = true;
      if (receipt.status !== "failed") {
        target.workspace = receipt.cwd;
      }
      if (receipt.status === "failed" && target.state === "fenced") {
        fail(graph, target, {
          at: Date.now(),
          reason: receipt.reason ?? "launch failed",
          isUncertain: false,
        });
      }
    });
  }

  async dispatch(run: Graph, effect: Effect): Promise<void> {
    const { id, bundle } = effect;
    if (bundle === undefined) {
      throw new Error("missing capacity bundle");
    }
    if (effect.isLaunched !== true) {
      await this.launch(run, effect, bundle);
      return;
    }
    const receipt = await command(this.root, { op: "inspect", launchKey: id });
    if (effect.fleetAttempt !== undefined) {
      // Sending may have succeeded immediately before the coordinator died,
      // including when the worker exited before the caller saw its receipt.
      const prior = await command(this.root, { op: "lookup", launchKey: id, id });
      if (prior.receipt !== null) {
        this.recordReceipt(run.id, id, prior.receipt);
        return;
      }
    }
    if (receipt.status !== "ready" || receipt.episode === undefined) {
      if (["failed", "exited", "settled"].includes(receipt.status)) {
        this.store.update(run.id, (graph) =>
          fail(graph, validate(graph, id), {
            at: Date.now(),
            reason: `session ended before dispatch: ${receipt.reason ?? "it did not say why"}`,
            isUncertain: effect.fleetAttempt !== undefined,
          }),
        );
        return;
      }
      throw new Error(`session is still ${receipt.status}, not ready`);
    }
    if (effect.fleetAttempt === undefined) {
      if (!(await matchesTemplate(run, effect, receipt))) {
        this.store.update(run.id, (graph) =>
          fail(graph, validate(graph, id), {
            at: Date.now(),
            reason: mismatchReason(run, receipt),
            isUncertain: false,
          }),
        );
        return;
      }
      validate(this.store.read(run.id), id);
      const assigned = await command(this.root, {
        op: "assign",
        bundle,
        launchKey: id,
        episode: receipt.episode,
        id,
        goal: effect.node,
        criteria: effect.fingerprint,
      });
      this.store.update(run.id, (graph) => {
        const target = currentEffect(graph, id);
        ready(target, receipt);
        target.fleetAttempt = assigned.task.attempt;
      });
    } else {
      this.rebind(run.id, effect, receipt);
    }
    await this.sendInput(run.id, id);
  }

  rebind(runId: string, effect: Effect, receipt: ManagedLaunch): void {
    const episode = adopted(effect, receipt);
    if (episode !== effect.episode) {
      this.store.update(runId, (graph) => {
        const target = currentEffect(graph, effect.id);
        target.episode = adopted(target, receipt);
      });
    }
  }

  recordReceipt(runId: string, id: string, receipt: ActionReceipt | null): void {
    this.store.update(runId, (graph) => {
      const effect = validate(graph, id);
      if (
        receipt === null ||
        receipt.id !== id ||
        receipt.generation !== effect.generation ||
        receipt.sender !== effect.seat
      ) {
        fail(graph, effect, { at: Date.now(), reason: "receipt identity mismatch", isUncertain: true });
      } else if (receipt.outcome === "refused") {
        fail(graph, effect, { at: Date.now(), reason: "input refused", isUncertain: false });
      } else {
        effect.state = "actuated";
      }
    });
  }

  async sendInput(runId: string, id: string): Promise<void> {
    const run = this.store.read(runId);
    const effect = validate(run, id);
    try {
      const { receipt } = await command(this.root, actionOf(run, effect));
      this.recordReceipt(runId, id, receipt);
    } catch (error) {
      if (!(error instanceof DaemonRefusal)) {
        throw error;
      }
      this.store.update(runId, (graph) =>
        fail(graph, validate(graph, id), { at: Date.now(), reason: error.message, isUncertain: true }),
      );
    }
  }

  async answer(runId: string, id: string): Promise<void> {
    // The graph holds the exact approved payload before any write. Repeating a
    // delivery after reply loss uses the original sender and prompt action key.
    const prior = currentEffect(this.store.read(runId), id);
    if (prior.state !== "actuated" || pendingAnswer(prior) === undefined) {
      return;
    }
    this.rebind(runId, prior, await command(this.root, { op: "inspect", launchKey: id }));
    const run = this.store.read(runId);
    const effect = currentEffect(run, id);
    const prompt = pendingAnswer(effect);
    if (effect.state !== "actuated" || prompt === undefined || effect.deadline <= Date.now()) {
      return;
    }
    const step = run.activations[effect.activation];
    if (step?.phase !== "executing" || step.attempts !== effect.attempt) {
      throw new Error("stale prompt");
    }
    authorize(run, step);
    const input = actionOf(run, effect);
    const { native, call, callFingerprint, answer } = prompt;
    let kind = "answer_question";
    if (prompt.kind === "permission") {
      kind = "answer_prompt";
    }
    const payload = {
      native,
      call,
      prompt: prompt.prompt,
      ...answer,
      ...(callFingerprint !== undefined && { callFingerprint }),
    };
    const { receipt } = await command(this.root, {
      ...input,
      action: {
        ...input.action,
        id: answerId(prompt),
        class: "control",
        kind,
        payload,
        targetEntity: { kind: "prompt", id: prompt.prompt, expectedState: "open" },
      },
    });
    if (
      receipt?.sender !== input.action.sender ||
      receipt.id !== answerId(prompt) ||
      receipt.generation !== effect.generation
    ) {
      throw new Error("prompt receipt identity mismatch");
    }
    this.store.update(runId, (graph) => {
      noteAnswer(currentEffect(graph, id), receipt.id, receipt.outcome);
    });
  }

  /** Sends the next authorized steer into the turn it is for. A lost reply is asked again under the same id. */
  async steer(runId: string, id: string): Promise<void> {
    const prior = currentEffect(this.store.read(runId), id);
    if (pendingSteer(prior) === undefined) {
      return;
    }
    this.rebind(runId, prior, await command(this.root, { op: "inspect", launchKey: id }));
    const run = this.store.read(runId);
    const effect = currentEffect(run, id);
    const entry = pendingSteer(effect);
    const { turn } = effect.proof;
    if (entry === undefined || turn === undefined || effect.deadline <= Date.now()) {
      return;
    }
    const input = actionOf(run, effect);
    const { receipt } = await command(this.root, {
      ...input,
      action: {
        ...input.action,
        id: entry.id,
        // The pipe looks again as it sends it: one that comes too late is refused, and begins no turn of its own.
        payload: { text: entry.text, turn },
        targetEntity: { kind: "turn", id: turn, expectedState: "open" },
      },
    });
    if (
      receipt?.id !== entry.id ||
      receipt.sender !== effect.seat ||
      receipt.generation !== effect.generation
    ) {
      throw new Error("steer receipt identity mismatch");
    }
    this.store.update(runId, (graph) => {
      noteSteer(currentEffect(graph, id), entry.id, receipt.outcome);
    });
  }

  async release(runId: string, effect: Effect): Promise<void> {
    const folder = await cleanAttempt(this.root, effect);
    const { bundle } = effect;
    if (bundle !== undefined) {
      const members = this.store.read(runId).effects.filter((e) => e.bundle === bundle);
      if (members.every((e) => e.id === effect.id || e.state === "revoked" || e.cleanup === "settled")) {
        try {
          await command(this.root, { op: "release", bundle });
        } catch (error) {
          if (!(error instanceof DaemonRefusal) || error.message !== MANAGED_UNKNOWN_BUNDLE) {
            throw error;
          }
        }
      }
    }
    this.store.update(runId, (graph) => {
      const target = currentEffect(graph, effect.id);
      target.cleanup = "settled";
      target.folder = folder;
    });
  }
}

export { ManagedDispatch, validate };
