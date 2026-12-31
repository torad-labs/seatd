import type { Endpoint } from "@seatd/program/reactions";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import {
  MANAGED_UNKNOWN_BUNDLE,
  MANAGED_UNKNOWN_LAUNCH,
  type ManagedLaunch,
  type ManagedReply,
  type ManagedRequest,
} from "@seatd/protocol/managed-pipes";
import { checkProgramEnv } from "@seatd/protocol/program-stdio";
import { envDenylistOf } from "@seatd/protocol/seatd-environment";
import { agentTurnPayloadOf } from "./agent-turn-payload.policy.ts";
import { launchTemplate } from "./confined.adapter.ts";
import { active, archiveAssignment, verifyAssignment } from "./endpoint-assignment.adapter.ts";
import { turnClaim, wireAgentActionOf } from "./endpoint-catalog.policy.ts";
import { declaredReceipt, managedTemplate } from "./endpoint-driver.policy.ts";
import { payloadOf } from "./endpoint-evidence.policy.ts";
import { endpointAction, identities, owned, ready, type Spec } from "./endpoint-identity.policy.ts";
import { catalog, Recording, reconcile } from "./endpoint-recording.adapter.ts";
import { confirmRetired } from "./endpoint-settled.adapter.ts";
import { changed, checkTime, type Limit, pause } from "./endpoint-wait.adapter.ts";
import type { Live } from "./lifetime.types.ts";
import { command, DaemonRefusal } from "./managed.adapter.ts";
import type { Binding, Receipt, Request } from "./reactions.policy.ts";
import type { Checker, Claim } from "./reactions.service.ts";

function checkEndpointEnv(endpoint: Endpoint): void {
  if (endpoint.stdio) {
    const deny = envDenylistOf(Bun.env);
    if (!deny.ok) {
      throw new Error(deny.error);
    }
    for (const mapping of Object.values(endpoint.stdio)) {
      for (const name of Object.keys(mapping.env ?? {})) {
        checkProgramEnv(name, deny.value);
      }
    }
  }
}

const RELAUNCH_MS = 500;

/**
 * Asks the daemon for the launch. While it answers that it proved nothing of the launch was started,
 * as when it was stopped while it began one, the same launch is asked again, which starts it. A
 * daemon that ends meanwhile ends this host too, and the run is opened again by the next one.
 */
async function launched(
  root: string,
  request: Extract<ManagedRequest, { op: "launch" }>,
  limit: Limit,
): Promise<ManagedReply<"launch">> {
  const launch = await command(root, request, limit);
  const isOver = Date.now() + RELAUNCH_MS >= limit.deadline;
  if (launch.status !== "failed" || launch.unstarted !== true || isOver) {
    return launch;
  }
  await pause(limit, RELAUNCH_MS);
  return await launched(root, request, limit);
}

async function openEndpoint(root: string, spec: Spec, signal: AbortSignal): Promise<Live> {
  const { id, bundle, seat, session, launchKey } = identities(spec);
  const template = launchTemplate(root, launchKey, spec.endpoint);
  const limit = { deadline: spec.deadline, signal };
  const { realmPolicy } = template;
  checkEndpointEnv(spec.endpoint);
  const reservation = await command(root, { op: "reserve", bundle, ids: [id] }, limit);
  if (reservation.released) {
    throw new Error("Endpoint capacity already released");
  }
  const launch = await launched(
    root,
    {
      op: "launch",
      launchKey,
      session,
      seat,
      template: managedTemplate(spec.endpoint, template),
      ...(realmPolicy && { realmPolicy }),
      scoped: true,
    },
    limit,
  );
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
  const { task } = await command(
    root,
    {
      op: "assign",
      launchKey,
      bundle,
      episode: current.episode,
      id,
      goal: template.id,
      criteria: "application",
    },
    limit,
  );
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

async function send(
  root: string,
  recording: Recording,
  { actionKind, limit }: { readonly actionKind: string; readonly limit: Limit },
): Promise<void> {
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
  const envelope = payloadOf(evidence.request);
  let actionPayload: JsonObject = envelope;
  if (evidence.isAgentTurn) {
    actionPayload = agentTurnPayloadOf(evidence.request, evidence.endpoint);
  }
  const { receipt } = await command(
    root,
    {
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
    },
    limit,
  );
  if (receipt === null) {
    throw new Error("Missing endpoint transport receipt");
  }
  evidence.confirmed(receipt);
}

async function endpointChecker(root: string, spec: Spec, live: Live, signal: AbortSignal): Promise<Checker> {
  const limit = { deadline: spec.deadline, signal };
  const row = await inspect(root, spec, live, limit);
  const first = await catalog(spec.endpoint, row);
  if (row.status === "ready") {
    await verifyAssignment(root, row, { id: identities(spec).id, attempt: live.attempt }, limit);
  }

  function recording(request: Request, launch: ManagedLaunch): Recording {
    checkTime(limit);
    if (
      request.run !== spec.run ||
      JSON.stringify(request.binding) !== JSON.stringify(live.binding) ||
      !spec.endpoint.actions.includes(endpointAction(spec, request.action))
    ) {
      throw new Error("Wrong endpoint request");
    }
    return new Recording(launch, first, request);
  }

  async function result(journal: Recording, mode?: "recorded"): Promise<Receipt | undefined> {
    const receipt = await reconcile(root, journal, limit, mode);
    return receipt && declaredReceipt(spec, receipt);
  }

  return {
    beforeClaim(request: Request): Promise<Claim | undefined> {
      if (wireAgentActionOf(spec.endpoint, endpointAction(spec, request.action)) === "prompt") {
        return Promise.resolve({ turn: turnClaim(first.frame, request) });
      }
      return Promise.resolve(undefined);
    },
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
        const prior = await command(
          root,
          { op: "lookup", launchKey: spec.key, id: journal.evidence.id },
          limit,
        );
        if (prior.receipt === null) {
          const actionKind = wireAgentActionOf(spec.endpoint, endpointAction(spec, request.action));
          await send(root, journal, { actionKind, limit });
        }
      }
      return await result(journal);
    },
    lookup: (request: Request, mode?: "recorded") => result(recording(request, row), mode),
  };
}

async function retireEndpoint(
  root: string,
  spec: Spec,
  signal: AbortSignal,
  cleanupMs = spec.endpoint.cleanupMs,
): Promise<void> {
  const { bundle, launchKey } = identities(spec);
  const limit = { signal, deadline: Date.now() + cleanupMs };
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
  const activeEpisode = (await archiveAssignment(root, row, limit)) ?? episode;
  const retired = await command(root, { op: "retire", launchKey, episode: activeEpisode }, limit);
  if (retired.status !== "settled") {
    await confirmRetired(root, retired, limit);
  }
}

export type { Spec } from "./endpoint-identity.policy.ts";
export { endpointChecker, inspect as inspectEndpoint, openEndpoint, retireEndpoint };
