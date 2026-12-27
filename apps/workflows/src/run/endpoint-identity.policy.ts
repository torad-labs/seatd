import type { Endpoint } from "@seatd/program/reactions";
import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import type { Live } from "./lifetime.types.ts";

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

export type { Spec };
export { identities, owned, ready };
