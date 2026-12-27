import type { Endpoint } from "@seatd/program/reactions";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import {
  MANAGED_UNKNOWN_BUNDLE,
  MANAGED_UNKNOWN_LAUNCH,
  type ManagedLaunch,
} from "@seatd/protocol/managed-pipes";
import { checkProgramEnv } from "@seatd/protocol/program-stdio";
import { envDenylistOf } from "@seatd/protocol/seatd-environment";
import { launchTemplate } from "./confined.adapter.ts";
import { active, archiveAssignment, verifyAssignment } from "./endpoint-assignment.adapter.ts";
import { declaredReceipt, managedTemplate } from "./endpoint-driver.policy.ts";
import { agentTurnPayloadOf, bareActionName, payloadOf } from "./endpoint-evidence.policy.ts";
import { catalog, Recording, reconcile } from "./endpoint-recording.adapter.ts";
import { confirmRetired } from "./endpoint-settled.adapter.ts";
import { changed, checkTime, type Limit } from "./endpoint-wait.adapter.ts";
import type { Live } from "./lifetime.types.ts";
import { command, DaemonRefusal } from "./managed.adapter.ts";
import type { Binding, Receipt, Request } from "./reactions.policy.ts";
import type { Checker } from "./reactions.service.ts";

interface Spec {
  readonly run: string;
  readonly key: string;
  readonly endpoint: Endpoint;
  readonly deadline: number;
  /** Session owner key when a shared service endpoint serves multiple client runs. */
  readonly sessionRun?: string;
}

const SEAT_LENGTH = 16;

interface Identities {
  readonly id: string;
  readonly bundle: string;
  readonly seat: string;
  readonly session: string;
  readonly launchKey: string;
}

function identities({ key, endpoint, run, sessionRun }: Spec): Identities {
  return {
    id: `work-${key}`,
    bundle: `capacity-${key}`,
    seat: key.slice(0, SEAT_LENGTH),
    session: `${sessionRun ?? run}:${endpoint.template.id}`,
    launchKey: key,
  };
}

function owned(spec: Spec, row: ManagedLaunch): void {
  const { id, launchKey, seat, session } = identities(spec);
  if (
    row.scoped !== true ||
    row.launchKey !== launchKey ||
    row.seat !== seat ||
    row.session !== session ||
    row.declaration !== spec.endpoint.template.id ||
    (row.assignment !== undefined && row.assignment.id !== id)
  ) {
    throw new Error("Endpoint launch or assignment changed");
  }
}

function ready(spec: Spec, row: ManagedLaunch): Omit<Live, "attempt"> {
  owned(spec, row);
  const { binding, child, source, episode, seat } = row;
  if (
    row.status !== "ready" ||
    binding === undefined ||
    binding.generation !== row.generation ||
    child === undefined ||
    source === undefined ||
    episode === undefined
  ) {
    throw new Error(`Endpoint not ready: ${row.reason ?? row.status}`);
  }
  return { binding, child, source, episode, seat };
}

async function openEndpoint(root: string, spec: Spec, signal: AbortSignal): Promise<Live> {
  const { id, bundle, seat, session, launchKey } = identities(spec);
  const template = launchTemplate(root, launchKey, spec.endpoint);
  const limit = { deadline: spec.deadline, signal };
  checkTime(limit);
  const { realmPolicy } = template;
  if (spec.endpoint.stdio) {
    const deny = envDenylistOf(Bun.env);
    if (!deny.ok) {
      throw new Error(deny.error);
    }
    for (const mapping of Object.values(spec.endpoint.stdio)) {
      for (const name of Object.keys(mapping.env ?? {})) {
        checkProgramEnv(name, deny.value);
      }
    }
  }
  const reservation = await command(root, { op: "reserve", bundle, ids: [id] }, limit);
  if (reservation.released) {
    throw new Error("Endpoint capacity already released");
  }
  checkTime(limit);
  const launch = await command(root, {
    op: "launch",
    launchKey,
    session,
    seat,
    template: managedTemplate(spec.endpoint, template),
    ...(realmPolicy && { realmPolicy }),
    scoped: true,
  }, limit);
  owned(spec, launch);
  if (launch.status === "failed") {
    throw new Error(launch.reason ?? "Endpoint launch failed");
  }
  const row = await changed(launch.directory, limit, async () => {
    const inspected = await command(root, { op: "inspect", launchKey }, limit);
    if (inspected.status === "reserved" || inspected.status === "registered") {
      return;
    }
    return inspected;
  });
  const current = ready(spec, row);
  await catalog(spec.endpoint, row);
  checkTime(limit);
  const { task } = await command(root, {
    op: "assign",
    launchKey,
    bundle,
    episode: current.episode,
    id,
    goal: template.id,
    criteria: "application",
  }, limit);
  active(task, row, id);
  return { ...current, attempt: task.attempt };
}

async function inspect(root: string, spec: Spec, live: Live, limit?: Limit): Promise<ManagedLaunch> {
  const row = await command(root, { op: "inspect", launchKey: spec.key }, limit);
  owned(spec, row);
  if (
    row.assignment?.attempt !== live.attempt ||
    row.source !== live.source ||
    row.child !== live.child ||
    row.seat !== live.seat ||
    row.generation !== live.binding.generation ||
    (row.binding !== undefined && JSON.stringify(row.binding) !== JSON.stringify(live.binding))
  ) {
    throw new Error("Endpoint changed since admission");
  }
  if (row.episode !== live.episode) {
    const lineage = await command(root, { op: "lineage", episode: live.episode }, limit);
    if (lineage.launchKey !== spec.key || lineage.episode !== row.episode || lineage.origin !== row.origin) {
      throw new Error("Unproven endpoint adoption");
    }
  }
  return row;
}

async function send(root: string, recording: Recording, limit: Limit): Promise<void> {
  const { launch, evidence } = recording;
  const { episode, assignment, launchKey, seat, source, generation, child } = launch;
  if (
    episode === undefined ||
    assignment === undefined ||
    source === undefined ||
    generation === undefined ||
    child === undefined
  ) {
    throw new Error("Missing endpoint work fence");
  }
  await verifyAssignment(root, launch, assignment, limit);
  checkTime(limit);
  const envelope = payloadOf(evidence.request);
  const actionKind = bareActionName(evidence.request.action);
  let actionPayload: JsonObject = envelope;
  if (evidence.isAgentTurn) {
    actionPayload = agentTurnPayloadOf(evidence.request);
  }
  const { receipt } = await command(root, {
    op: "action",
    launchKey,
    episode,
    task: assignment,
    action: {
      id: envelope.id,
      source,
      sender: seat,
      expectedGeneration: generation,
      expectedChild: child,
      workId: `${assignment.id}:${assignment.attempt}`,
      class: "ordinary",
      kind: actionKind,
      payload: actionPayload,
    },
  }, limit);
  if (receipt === null) {
    throw new Error("Missing endpoint transport receipt");
  }
  evidence.confirmed(receipt);
}

async function endpointChecker(root: string, spec: Spec, live: Live, signal: AbortSignal): Promise<Checker> {
  const limit = { deadline: spec.deadline, signal };
  checkTime(limit);
  const row = await inspect(root, spec, live, limit);
  const first = await catalog(spec.endpoint, row);
  if (row.status === "ready") {
    await verifyAssignment(root, row, { id: identities(spec).id, attempt: live.attempt }, limit);
  }

  function recording(request: Request, launch: ManagedLaunch): Recording {
    checkTime(limit);
    const bare = bareActionName(request.action);
    if (
      request.run !== spec.run ||
      JSON.stringify(request.binding) !== JSON.stringify(live.binding) ||
      !(spec.endpoint.actions.includes(request.action) || spec.endpoint.actions.includes(bare))
    ) {
      throw new Error("Wrong endpoint request");
    }
    return new Recording(launch, first, request);
  }

  async function result(journal: Recording): Promise<Receipt | undefined> {
    const receipt = await reconcile(root, journal, limit);
    return receipt && declaredReceipt(spec.endpoint, receipt);
  }

  return {
    current(): Binding | undefined {
      if (signal.aborted) {
        return undefined;
      }
      return live.binding;
    },
    async send(request: Request): Promise<Receipt | undefined> {
      const current = await inspect(root, spec, live, limit);
      ready(spec, current);
      const journal = recording(request, current);
      await journal.read(limit);
      if (!(journal.evidence.admitted || journal.closed)) {
        const prior = await command(root, { op: "lookup", launchKey: spec.key, id: journal.evidence.id }, limit);
        if (prior.receipt === null) {
          await send(root, journal, limit);
        }
      }
      return await result(journal);
    },
    lookup: (request: Request) => result(recording(request, row)),
  };
}

async function retireEndpoint(root: string, spec: Spec, signal: AbortSignal): Promise<void> {
  const { bundle, launchKey } = identities(spec);
  const limit = { signal, deadline: Date.now() + spec.endpoint.cleanupMs };
  checkTime(limit);
  try {
    await command(root, { op: "release", bundle }, limit);
  } catch (error) {
    if (!(error instanceof DaemonRefusal && error.message === MANAGED_UNKNOWN_BUNDLE)) {
      throw error;
    }
  }
  let row: ManagedLaunch;
  try {
    row = await command(root, { op: "inspect", launchKey }, limit);
  } catch (error) {
    if (error instanceof DaemonRefusal && error.message === MANAGED_UNKNOWN_LAUNCH) {
      return;
    }
    throw error;
  }
  owned(spec, row);
  if (row.episode === undefined && row.status !== "failed") {
    row = await changed(row.directory, limit, async () => {
      const observed = await command(root, { op: "inspect", launchKey }, limit);
      owned(spec, observed);
      if (observed.episode === undefined && observed.status !== "failed") {
        return;
      }
      return observed;
    });
  }
  if (row.status === "failed") {
    return;
  }
  const { episode } = row;
  if (episode === undefined) {
    throw new Error("Endpoint registration still in progress");
  }
  await archiveAssignment(root, row, limit);
  const retired = await command(root, { op: "retire", launchKey, episode }, limit);
  if (retired.status !== "settled") {
    await confirmRetired(root, retired, limit);
  }
}

export type { Live } from "./lifetime.types.ts";
export type { Spec };
export { endpointChecker, inspect as inspectEndpoint, openEndpoint, retireEndpoint };
