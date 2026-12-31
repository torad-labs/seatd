import { isPipeSandboxedEndpoint } from "@seatd/program/capabilities";
import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import { capLaunchKey, resolveCapabilityAction } from "./cluster-order.policy.ts";
import { inspectEndpoint } from "./endpoint.adapter.ts";
import { verifyAssignment } from "./endpoint-assignment.adapter.ts";
import { turnClaim, wireAgentActionOf } from "./endpoint-catalog.policy.ts";
import { payloadOf } from "./endpoint-evidence.policy.ts";
import { endpointAction, type Spec } from "./endpoint-identity.policy.ts";
import { catalog, Recording } from "./endpoint-recording.adapter.ts";
import { changed, type Limit } from "./endpoint-wait.adapter.ts";
import type { Lifetime, Live } from "./lifetime.types.ts";
import { command } from "./managed.adapter.ts";
import type { Request } from "./reactions.policy.ts";
import { digest } from "./values.policy.ts";

interface Invocation {
  readonly spec: Spec;
  readonly live: Live;
}

function ownedInvocation(row: Lifetime, request: Request, deadline: number): Invocation | undefined {
  const { plan, run } = row;
  if (request.run !== run) {
    return;
  }
  const member = resolveCapabilityAction(plan.caps ?? [], request.action)?.capability;
  if (member?.kind === "pipe-tool" || member?.kind === "pipe-agent") {
    const live = row.capLives?.[member.id];
    if (live?.kind !== member.kind) {
      throw new Error("Missing original command owner");
    }
    return {
      spec: { run, key: capLaunchKey(row.key, member.id), endpoint: member.endpoint, deadline },
      live,
    };
  }
  if (plan.endpoint && row.live && !row.ticket && !request.ticket) {
    return { spec: { run, key: row.key, endpoint: plan.endpoint, deadline }, live: row.live };
  }
}

// The receiver owns the process or conversation. Never use a PID or
// cancel a whole session: the target is the original prompt or command ID.
async function interruptInvocation(
  root: string,
  row: Lifetime,
  request: Request,
  limit: Limit & { turn?: string | null | undefined },
): Promise<void> {
  const invocation = ownedInvocation(row, request, limit.deadline);
  if (!invocation) {
    return;
  }
  const { spec, live } = invocation;
  const { io, adapter } = spec.endpoint.template;
  const isStdio = io === "stdio" && adapter === "stdio";
  const isPrompt = wireAgentActionOf(spec.endpoint, endpointAction(spec, request.action)) === "prompt";
  const hasNonPipeConfinement =
    spec.endpoint.confinement !== undefined && !isPipeSandboxedEndpoint(spec.endpoint);
  if (hasNonPipeConfinement || !(isStdio || isPrompt)) {
    return;
  }
  const launch = await inspectEndpoint(root, spec, live, limit);
  if (!(isStdio || (await canCancelTurn(invocation, launch, request, limit)))) {
    return;
  }
  await sendInterruption(root, launch, limit, { request, isStdio });
}

async function canCancelTurn(
  { spec, live }: Invocation,
  launch: ManagedLaunch,
  request: Request,
  limit: Limit & { turn?: string | null | undefined },
): Promise<boolean> {
  const first = await catalog(spec.endpoint, launch);
  const turn = turnClaim(first.frame, { ...request, binding: live.binding });
  if (limit.turn !== undefined && turn !== limit.turn) {
    throw new Error("Displaced prompt binding or catalog changed");
  }
  if (turn === null) {
    return false;
  }
  // A submitted prompt may still be queued. A cancellation before
  // turn.started would be rejected as stale, leaving the old turn running.
  const record = new Recording(launch, first, { ...request, binding: live.binding });
  return changed(launch.directory, limit, async () => {
    await record.read(limit);
    if (record.closed || record.evidence.result) {
      return false;
    }
    if (record.evidence.turnFacts.some(({ kind }) => kind === "turn.started")) {
      return true;
    }
  });
}

async function sendInterruption(
  root: string,
  launch: ManagedLaunch,
  limit: Limit & { turn?: string | null | undefined },
  { request, isStdio }: { request: Request; isStdio: boolean },
): Promise<void> {
  const { launchKey, episode, assignment, seat, source, child, generation } = launch;
  if (
    episode === undefined ||
    episode === "" ||
    !assignment ||
    source === undefined ||
    source === "" ||
    child === undefined ||
    generation === undefined
  ) {
    throw new Error("Missing displaced command fence");
  }
  await verifyAssignment(root, launch, assignment, limit);
  const target = payloadOf(request).id;
  let kind = "cancelTurn";
  let payload: { target: string } | { turnActionId: string } = { turnActionId: target };
  if (isStdio) {
    kind = "program.cancel";
    payload = { target };
  }
  const id = digest([kind, target]);
  const { receipt } = await command(
    root,
    {
      op: "action",
      launchKey,
      episode,
      task: assignment,
      action: {
        source,
        sender: seat,
        expectedGeneration: generation,
        expectedChild: child,
        workId: `${assignment.id}:${assignment.attempt}`,
        class: "ordinary",
        kind,
        id,
        payload,
      },
    },
    limit,
  );
  if (
    !receipt ||
    receipt.id !== id ||
    receipt.sender !== seat ||
    receipt.generation !== generation ||
    // A turn can finish between lookup and cancel. Even if the receiver
    // declines interruption, only its original application can settle it.
    (isStdio && receipt.outcome === "refused")
  ) {
    throw new Error("Displaced command interruption was not admitted");
  }
}

export { interruptInvocation };
