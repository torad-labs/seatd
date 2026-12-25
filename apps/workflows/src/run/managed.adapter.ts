import { connectToDaemon } from "@seatd/client/fleet-connection";
import { managed } from "@seatd/client/seatd-client";
import { ERROR_CODE } from "@seatd/protocol/error-codes";
import {
  MANAGED_UNKNOWN_LAUNCH,
  type ManagedLaunch,
  type ManagedReply,
  type ManagedRequest,
  PROFILE_ADAPTER,
} from "@seatd/protocol/managed-pipes";
import { isAdapterCatalog } from "@seatd/protocol/pipe-interfaces-catalog";
import { mountOf } from "../adapters/host-files/workflow-files.adapter.ts";
import type { Effect, Graph } from "./graph.types.ts";
import { recoveryBrief } from "./resolver.policy.ts";
import { nodeOf } from "./values.policy.ts";

class DaemonRefusal extends Error {
  /** The daemon cannot read the request or does not offer what it asks for, so the same one is refused again. */
  readonly isMalformed: boolean;

  constructor(refusal: { readonly error: string; readonly reason: string }) {
    super(refusal.reason);
    this.isMalformed = refusal.error === ERROR_CODE.malformed;
  }
}

async function command<R extends ManagedRequest>(root: string, request: R): Promise<ManagedReply<R["op"]>> {
  const link = await connectToDaemon({ rootFlag: root, env: {} });
  if (!link.ok) {
    throw new Error("workflow daemon connection unavailable");
  }
  try {
    const reply = await managed(link.value, request);
    if (reply.ok) {
      return reply.value;
    }
    if (reply.error.kind === "refused") {
      throw new DaemonRefusal(reply.error);
    }
    throw new Error("managed command outcome unknown");
  } finally {
    link.value.close();
  }
}

// Leave room for the inbox socket beneath the daemon root. The durable launch
// and fleet identities remain full length.
const SEAT_LENGTH = 16;
function seatOf(id: string): string {
  return id.slice(0, SEAT_LENGTH);
}

function templateOf(run: Graph, effect: Effect): Extract<ManagedRequest, { op: "launch" }> {
  const { session, id } = effect;
  const template = run.plan.sessions[session ?? ""];
  if (template === undefined || session === undefined) {
    throw new Error("missing launch template");
  }
  const { argv, adapter } = template;
  const { group } = run.plan;
  let { cwd, workspace } = template;
  // A retiring generation cannot take input again. Start a fresh generation
  // in the same run-private workspace only once its predecessor is settled.
  for (const prior of run.effects.filter((candidate) => candidate.session === session)) {
    if (prior.id === id) {
      break;
    }
    if (prior.state !== "revoked" && prior.cleanup !== "settled") {
      throw new Error("previous generation still owns the session");
    }
    if (prior.workspace !== undefined) {
      workspace = "shared";
      cwd = prior.workspace;
    }
  }
  return {
    op: "launch",
    launchKey: id,
    session: `${run.id}:${session}`,
    seat: seatOf(id),
    ...(group !== undefined && { group }),
    template: { id: session, argv, cwd, workspace, adapter },
  };
}

function brief(run: Graph, effect: Effect): string {
  const spec = nodeOf(run, effect.node);
  let prompt = "Resolve this case with a declared outcome";
  if (spec.kind === "agent") {
    ({ prompt } = spec);
  }
  return JSON.stringify({
    prompt,
    ...(effect.recovery && recoveryBrief(run, effect)),
    inputs: effect.inputs,
    result: spec.result,
    requestId: effect.id,
    reply: "Return only the requested JSON object",
    outcomes: spec.edges.map((edge) => edge.outcome),
  });
}

function actionOf(run: Graph, effect: Effect): Extract<ManagedRequest, { op: "action" }> {
  const { id, episode, generation, child, seat, source, fleetAttempt } = effect;
  if (
    episode === undefined ||
    source === undefined ||
    generation === undefined ||
    seat === undefined ||
    child === undefined ||
    fleetAttempt === undefined
  ) {
    throw new Error("input missing managed registration");
  }
  return {
    op: "action",
    launchKey: id,
    episode,
    task: { id, attempt: fleetAttempt },
    action: {
      source,
      sender: seat,
      id,
      workId: `${id}:${fleetAttempt}`,
      expectedGeneration: generation,
      expectedChild: child,
      class: "ordinary",
      kind: "input",
      payload: { text: brief(run, effect) },
    },
  };
}

async function matchesTemplate(run: Graph, effect: Effect, receipt: ManagedLaunch): Promise<boolean> {
  const template = run.plan.sessions[effect.session ?? ""];
  const catalog: unknown = await Bun.file(`${receipt.directory}/catalog.json`).json();
  return (
    template !== undefined &&
    receipt.declaration === effect.session &&
    receipt.group === run.plan.group &&
    isAdapterCatalog(catalog) &&
    // A profile's own adapter, like one given whole, is known by its catalog alone.
    (template.adapter === PROFILE_ADAPTER ||
      template.adapter.trimStart().startsWith("{") ||
      catalog.adapter === template.adapter) &&
    template.interfaces.every((name) => catalog.interfaces.some((required) => required === name)) &&
    template.actions.every((name) => Object.hasOwn(catalog.actions, name))
  );
}

function ready(effect: Effect, receipt: ManagedLaunch): void {
  if (
    receipt.launchKey !== effect.id ||
    receipt.seat !== seatOf(effect.id) ||
    receipt.status !== "ready" ||
    receipt.episode === undefined ||
    receipt.source === undefined ||
    receipt.child === undefined ||
    receipt.generation === undefined
  ) {
    throw new Error("missing ready receipt");
  }
  effect.child = receipt.child;
  effect.source = receipt.source;
  effect.episode = receipt.episode;
  effect.origin = receipt.origin ?? receipt.episode;
  effect.generation = receipt.generation;
  effect.seat = receipt.seat;
  effect.journal = receipt.directory;
  effect.workspace = receipt.cwd;
  effect.mount = mountOf(receipt.cwd);
}

function adopted(effect: Effect, receipt: ManagedLaunch): string {
  if (
    receipt.status !== "ready" ||
    receipt.episode === undefined ||
    receipt.launchKey !== effect.id ||
    receipt.seat !== effect.seat ||
    receipt.source !== effect.source ||
    receipt.child !== effect.child ||
    receipt.generation !== effect.generation ||
    receipt.declaration !== effect.session ||
    receipt.assignment?.id !== effect.id ||
    receipt.assignment.attempt !== effect.fleetAttempt ||
    (receipt.origin ?? receipt.episode) !== (effect.origin ?? effect.episode)
  ) {
    throw new Error("unproven managed adoption");
  }
  return receipt.episode;
}

async function registrationOf(root: string, effect: Effect): Promise<ManagedLaunch | undefined> {
  try {
    return await command(root, { op: "inspect", launchKey: effect.id });
  } catch (error) {
    if (
      effect.isLaunched !== true &&
      error instanceof DaemonRefusal &&
      error.message === MANAGED_UNKNOWN_LAUNCH
    ) {
      return undefined;
    }
    throw error;
  }
}

/** Ends what is left of an attempt. Says where its session was, if it was ever launched. */
async function cleanAttempt(root: string, effect: Effect): Promise<string | undefined> {
  // It was revoked before it was launched.
  if (effect.state === "revoked") {
    return undefined;
  }
  const { id } = effect;
  const registration = await registrationOf(root, effect);
  if (registration === undefined) {
    return undefined;
  }
  const folder = registration.cwd;
  if (registration.status === "failed") {
    return folder;
  }
  // Inspection by the original launch key also covers loss of either reply
  // between daemon commit and local persistence. Never launch during cleanup.
  const { assignment: assigned } = registration;
  if (
    assigned !== undefined &&
    (assigned.id !== id || (effect.fleetAttempt !== undefined && assigned.attempt !== effect.fleetAttempt))
  ) {
    throw new Error("managed attempt was replaced");
  }
  const fleetAttempt = effect.fleetAttempt ?? assigned?.attempt;
  const { episode } = registration;
  if (episode === undefined) {
    throw new Error(`session is still ${registration.status}, not over`);
  }
  if (fleetAttempt !== undefined) {
    const work = { id, episode, attempt: fleetAttempt };
    if (effect.receipt !== undefined && effect.evidence !== undefined) {
      await command(root, { ...work, op: "report", artifact: effect.evidence });
    } else {
      await command(root, { ...work, op: "cancel" });
    }
    await command(root, { ...work, op: "archive" });
  }
  const retired = await command(root, { op: "retire", launchKey: id, episode });
  if (retired.status !== "settled") {
    throw new Error(`session is still ${retired.status}, not over`);
  }
  return folder;
}

export { actionOf, adopted, brief, cleanAttempt, command, DaemonRefusal, matchesTemplate, ready, templateOf };
