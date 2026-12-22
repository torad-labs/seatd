import type { Journal } from "./action-ledger.port.ts";
import type { PipeIdentity } from "./pipe-capability.policy.ts";

interface LaunchRequest {
  readonly launchKey: string;
  readonly session: string;
  readonly declaration: string;
  readonly cwd: string;
  readonly argv: readonly string[];
  readonly owner: string;
  /** Whether the daemon chose where the launch is recorded, and may have it removed when it is old. */
  readonly isDaemonKept?: boolean;
}
interface Registration extends PipeIdentity {
  readonly episode: string;
  readonly scope: string;
}
interface LaunchReceipt {
  readonly request: LaunchRequest;
  readonly status: "reserved" | "registered" | "ready" | "exited" | "failed";
  readonly registration?: Registration;
}
type LaunchEvent =
  | { readonly kind: "registered"; readonly registration: Registration }
  | { readonly kind: "ready" | "exited"; readonly episode: string; readonly generation: number }
  | { readonly kind: "replaced"; readonly previous: Registration; readonly registration: Registration }
  | { readonly kind: "failed" };
interface Supervisor {
  // A supervisor must establish containment before starting the launcher.
  start(request: LaunchRequest): Promise<LaunchEvent>;
  // Observation only. No evidence leaves the reservation intact.
  recover(request: LaunchRequest): Promise<LaunchEvent | undefined>;
}
function sameRegistration(left: Registration | undefined, right: Registration): boolean {
  return (
    left?.episode === right.episode &&
    left.scope === right.scope &&
    left.source === right.source &&
    left.generation === right.generation &&
    left.child === right.child
  );
}
function reservation(receipt: LaunchReceipt, event: LaunchEvent): LaunchReceipt {
  if (
    event.kind === "registered" &&
    event.registration.scope.length > 0 &&
    event.registration.episode.length > 0
  ) {
    return { ...receipt, status: "registered", registration: event.registration };
  }
  if (event.kind === "failed") {
    return { ...receipt, status: "failed" };
  }
  return receipt;
}
function transition(receipt: LaunchReceipt, event: LaunchEvent): LaunchReceipt {
  if (receipt.status === "reserved") {
    return reservation(receipt, event);
  }
  if (event.kind === "replaced") {
    const { previous, registration } = event;
    if (
      (receipt.status === "ready" || receipt.status === "registered") &&
      sameRegistration(receipt.registration, previous) &&
      registration.source === previous.source &&
      registration.generation > previous.generation &&
      registration.episode.length > 0 &&
      registration.scope.length > 0
    ) {
      return { ...receipt, registration, status: "registered" };
    }
    return receipt;
  }
  if (event.kind !== "ready" && event.kind !== "exited") {
    return receipt;
  }
  if (
    receipt.registration?.episode !== event.episode ||
    receipt.registration.generation !== event.generation
  ) {
    return receipt;
  }
  if (receipt.status === "registered" || (receipt.status === "ready" && event.kind === "exited")) {
    return { ...receipt, status: event.kind };
  }
  return receipt;
}
// One journal per managed session. Neither a missing response nor launcher
// exit frees the name for a second launch.
function reportLaunch(journal: Journal<LaunchReceipt>, event: LaunchEvent): LaunchReceipt {
  const prior = journal.load();
  if (prior === undefined) {
    throw new Error("missing launch reservation");
  }
  const next = transition(prior.value, event);
  if (prior.value !== next) {
    journal.commit(prior.revision, next);
  }
  return next;
}
function sameRequest(a: LaunchRequest, b: LaunchRequest): boolean {
  return (
    a.launchKey === b.launchKey &&
    a.session === b.session &&
    a.declaration === b.declaration &&
    a.cwd === b.cwd &&
    a.owner === b.owner &&
    JSON.stringify(a.argv) === JSON.stringify(b.argv)
  );
}
async function managedLaunch(
  request: LaunchRequest,
  options: { journal: Journal<LaunchReceipt>; supervisor: Supervisor },
): Promise<LaunchReceipt> {
  const { journal, supervisor } = options;
  const prior = journal.load();
  if (prior !== undefined) {
    if (!sameRequest(prior.value.request, request)) {
      throw new Error("launch conflict");
    }
    if (prior.value.status !== "reserved") {
      return prior.value;
    }
    const observed = await supervisor.recover(prior.value.request);
    if (observed === undefined) {
      return journal.load()?.value ?? prior.value;
    }
    return reportLaunch(journal, observed);
  }
  if (request.launchKey.length === 0 || request.argv.length === 0 || !request.cwd.startsWith("/")) {
    throw new Error("invalid managed launch");
  }
  const reserved = structuredClone(request);
  journal.commit(0, { request: reserved, status: "reserved" });
  const event = await supervisor.start(reserved);
  return reportLaunch(journal, event);
}

/** The pipe a launch is registered as. */
function currentPipe(launch: LaunchReceipt): PipeIdentity {
  const { registration, status } = launch;
  if (registration === undefined || (status !== "registered" && status !== "ready")) {
    throw new Error("managed seat is not registered");
  }
  return { source: registration.source, child: registration.child, generation: registration.generation };
}

export type { LaunchReceipt, LaunchRequest, Registration, Supervisor };
export { currentPipe, managedLaunch, reportLaunch, sameRegistration };
