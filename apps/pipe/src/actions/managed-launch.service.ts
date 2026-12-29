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
  readonly status: "registered" | "ready" | "exited";
  readonly registration: Registration;
}
type LaunchEvent =
  | { readonly kind: "ready" | "exited"; readonly episode: string; readonly generation: number }
  | { readonly kind: "replaced"; readonly previous: Registration; readonly registration: Registration };
function sameRegistration(left: Registration | undefined, right: Registration): boolean {
  return (
    left?.episode === right.episode &&
    left.scope === right.scope &&
    left.source === right.source &&
    left.generation === right.generation &&
    left.child === right.child
  );
}
function transition(receipt: LaunchReceipt, event: LaunchEvent): LaunchReceipt {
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
  if (
    receipt.registration.episode !== event.episode ||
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
    throw new Error("missing launch receipt");
  }
  const next = transition(prior.value, event);
  if (prior.value !== next) {
    journal.commit(prior.revision, next);
  }
  return next;
}

/** The pipe a launch is registered as. */
function currentPipe(launch: LaunchReceipt): PipeIdentity {
  const { registration, status } = launch;
  if (status !== "registered" && status !== "ready") {
    throw new Error("managed seat is not registered");
  }
  return { source: registration.source, child: registration.child, generation: registration.generation };
}

export type { LaunchReceipt, Registration };
export { currentPipe, reportLaunch, sameRegistration };
