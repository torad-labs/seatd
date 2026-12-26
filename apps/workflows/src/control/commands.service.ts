import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { CallResult, WorkflowPlan } from "@seatd/workflow/plan";
import { verifyPlan } from "@seatd/workflow/verify";
import { advance, resolveCase } from "../run/advance.machine.ts";
import type { Coordinator } from "../run/coordinator.service.ts";
import { newRun, stopRun } from "../run/graph.machine.ts";
import type { Graph, Principal } from "../run/graph.types.ts";
import { migrate } from "../run/migration.policy.ts";
import { answerPrompt } from "../run/prompt.policy.ts";
import { steer } from "../run/steer.policy.ts";
import { digest } from "../run/values.policy.ts";
import { authenticate, type OwnerMatch } from "./authority.adapter.ts";
import { requireFit } from "./workflow-frames.policy.ts";

const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/u;

function verified(value: unknown): WorkflowPlan {
  const verdict = verifyPlan(value);
  if (!verdict.ok) {
    throw new Error(
      verdict.diagnostics.map((d) => `${d.code}: ${d.message} [${d.trace.join(" → ")}]`).join("\n"),
    );
  }
  return verdict.plan;
}

function description(run: Graph, actor: Principal, coordinator?: Coordinator): unknown {
  const { id, status, digest: hash, cases, accepted, reason, migrations } = run;
  const effects = run.effects.map((effect) => ({
    id: effect.id,
    activation: effect.activation,
    node: effect.node,
    attempt: effect.attempt,
    state: effect.state,
    cleanup: effect.cleanup,
    reason: effect.reason,
    fault: effect.fault,
    evidence: effect.evidence,
    ...(actor.kind === "host" && { prompts: effect.proof.prompts, steers: effect.proof.steers }),
    ...(coordinator !== undefined &&
      actor.kind === "host" &&
      (effect.kind === "observe" || (run.plan.translator !== undefined && effect.session !== undefined)) && {
        facts: coordinator.store.events(run.id, effect.id),
      }),
    source: effect.source,
    episode: effect.episode,
  }));
  return { id, status, digest: hash, cases, accepted, effects, reason, migrations };
}

function resolution(request: JsonObject): CallResult {
  const { answer } = request;
  if (!isJsonObjectValue(answer)) {
    throw new Error("expected JSON answer");
  }
  if (typeof answer.outcome === "string" && isJsonObjectValue(answer.output)) {
    return { outcome: answer.outcome, output: answer.output };
  }
  let outcome = "accepted";
  if (answer.approved === true) {
    outcome = "approved";
  } else if (answer.approved === false) {
    outcome = "rejected";
  }
  return { outcome, output: answer };
}

function begin(coordinator: Coordinator, id: string, options: { actor: Principal; plan: unknown }): unknown {
  if (options.actor.kind !== "host") {
    throw new Error("only the host may load executable plans");
  }
  const { store } = coordinator;
  const plan = verified(options.plan);
  requireFit(plan);
  if (store.list().some((row) => row.id === id)) {
    const prior = store.read(id);
    if (prior.digest !== digest(plan)) {
      throw new Error("run id conflict");
    }
    return description(prior, options.actor);
  }
  if (store.isRemoved(id)) {
    throw new Error("run id belonged to a finished run that is no longer kept; use another");
  }
  const at = Date.now();
  const run = newRun(plan, { id, at });
  advance(run, at);
  store.create(run);
  coordinator.lookWithin(0);
  return description(run, options.actor);
}

function answered(run: Graph, request: JsonObject, options: { actor: Principal; caseId: string }): void {
  const { actor, caseId } = options;
  const { answer } = request;
  const isPrompt = run.effects.some((effect) => effect.proof.prompts.some((prompt) => prompt.id === caseId));
  if (isPrompt && isJsonObjectValue(answer)) {
    answerPrompt(run, caseId, { actor, answer, at: Date.now() });
  } else {
    resolveCase(run, caseId, { actor, result: resolution(request), at: Date.now() });
  }
}

function change(run: Graph, request: JsonObject, actor: Principal): void {
  const { action, caseId, effect, text } = request;
  if (action === "steer" && typeof effect === "string" && typeof text === "string") {
    steer(run, effect, { actor, text, at: Date.now() });
  } else if (action === "resolve" && typeof caseId === "string") {
    answered(run, request, { actor, caseId });
  } else if (actor.kind === "host" && action === "cancel") {
    stopRun(run, { status: "cancelled", reason: "cancelled by host" });
  } else if (actor.kind === "host" && action === "migrate" && typeof request.digest === "string") {
    const plan = verified(request.plan);
    requireFit(plan);
    migrate(run, plan, { at: Date.now(), digest: request.digest });
  } else {
    throw new Error("invalid or unauthorized workflow command");
  }
}

function execute(
  coordinator: Coordinator,
  request: JsonObject,
  actor: Principal,
  authenticated: () => AbortSignal,
): unknown {
  const { store } = coordinator;
  const { action, id } = request;
  if (actor.kind === "seat" && action !== "show") {
    throw new Error("a session may observe its run only");
  }
  if (action === "list") {
    return store.list();
  }
  if (typeof id !== "string" || !IDENTIFIER.test(id)) {
    throw new Error("invalid run id");
  }
  if (action === "run") {
    return begin(coordinator, id, { actor, plan: request.plan });
  }
  if (action === "case-event" && actor.kind === "host" && typeof request.cursor === "number") {
    return store.nextCase(id, request.cursor, authenticated());
  }
  if (action === "show") {
    const run = store.read(id);
    if (
      actor.kind === "seat" &&
      !run.effects.some((e) => e.episode === actor.episode && e.seat === actor.seat)
    ) {
      throw new Error("not a participant");
    }
    return description(run, actor, coordinator);
  }
  const changed = store.update(id, (run) => change(run, request, actor));
  coordinator.lookWithin(0);
  return description(changed, actor);
}

async function respond(
  coordinator: Coordinator,
  payload: JsonValue,
  authenticated: () => AbortSignal,
  matches?: OwnerMatch,
): Promise<unknown> {
  if (!isJsonObjectValue(payload) || typeof payload.token !== "string") {
    throw new Error("invalid request");
  }
  const { role } = payload;
  if (role !== undefined && typeof role !== "string") {
    throw new Error("invalid role");
  }
  const actor = await authenticate(
    coordinator.root,
    {
      token: payload.token,
      ...(role !== undefined && { role }),
    },
    matches,
  );
  if (coordinator.isStopped) {
    throw new Error("workflow service stopping");
  }
  return execute(coordinator, payload, actor, authenticated);
}

export { respond, verified };
