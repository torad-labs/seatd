import { capLaunchKey, resolveCapabilityAction } from "./cluster-order.policy.ts";
import { inspectEndpoint } from "./endpoint.adapter.ts";
import { verifyAssignment } from "./endpoint-assignment.adapter.ts";
import { payloadOf } from "./endpoint-evidence.policy.ts";
import type { Spec } from "./endpoint-identity.policy.ts";
import type { Limit } from "./endpoint-wait.adapter.ts";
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
  if (member?.kind === "pipe-tool") {
    const live = row.capLives?.[member.id];
    if (live?.kind !== "pipe-tool") {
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

// Only the built-in stdio launcher owns an independently stoppable invocation.
// It keeps the child handle; never signal a PID read from a journal or stop
// the whole seat. Replaying this control addresses the same old invocation.
async function interruptInvocation(
  root: string,
  row: Lifetime,
  request: Request,
  limit: Limit,
): Promise<void> {
  const invocation = ownedInvocation(row, request, limit.deadline);
  if (!invocation) {
    return;
  }
  const { spec, live } = invocation;
  const { io, adapter } = spec.endpoint.template;
  if (io !== "stdio" || adapter !== "stdio" || spec.endpoint.confinement) {
    return;
  }
  const launch = await inspectEndpoint(root, spec, live, limit);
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
  const id = digest(["program.cancel", target]);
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
        kind: "program.cancel",
        id,
        payload: { target },
      },
    },
    limit,
  );
  if (
    !receipt ||
    receipt.id !== id ||
    receipt.sender !== seat ||
    receipt.generation !== generation ||
    receipt.outcome === "refused"
  ) {
    throw new Error("Displaced command interruption was not admitted");
  }
}

export { interruptInvocation };
