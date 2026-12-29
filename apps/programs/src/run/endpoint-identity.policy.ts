import type { Endpoint } from "@seatd/program/reactions";
import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import type { Live } from "./lifetime.types.ts";

interface Spec {
  readonly run: string;
  readonly key: string;
  readonly endpoint: Endpoint;
  readonly deadline: number;
  /** The capability that owns the endpoint, when requests may name it in front of an action. */
  readonly capId?: string;
  /** Who the session belongs to when it is not the run alone: a shared service, or one of several capabilities. */
  readonly sessionRun?: string;
}

/** The endpoint's own name for a requested action. */
function endpointAction({ endpoint, capId }: Pick<Spec, "endpoint" | "capId">, action: string): string {
  if (capId !== undefined && action.startsWith(`${capId}.`)) {
    const own = action.slice(capId.length + 1);
    if (endpoint.actions.includes(own)) {
      return own;
    }
  }
  if (endpoint.actions.includes(action)) {
    return action;
  }
  return action.slice(action.indexOf(".") + 1);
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

export type { Spec };
export { endpointAction, identities, owned, ready };
