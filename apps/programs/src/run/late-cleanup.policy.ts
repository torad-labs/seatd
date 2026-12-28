import type { Lifetime } from "./lifetime.types.ts";
import type { Cut } from "./reactions.types.ts";

class EndpointDeadlineError extends Error {
  constructor(message = "Endpoint deadline elapsed", options?: ErrorOptions) {
    super(message, options);
    this.name = "EndpointDeadlineError";
  }
}

function holdsSharedWorkspace(row: Lifetime): boolean {
  const { caps, endpoint } = row.plan;
  if (caps !== undefined && caps.length > 0) {
    return caps.some(
      (cap) =>
        cap.kind !== "service" &&
        cap.kind !== "daemon-stream" &&
        cap.endpoint.template.workspace === "shared",
    );
  }
  return endpoint?.template.workspace === "shared";
}

const TRANSIENT_RETIRE_REFUSALS: ReadonlySet<string> = new Set([
  "worker is cancelling",
  "managed work is cancelling",
  "managed operation incomplete; reconcile the keyed receipt",
]);

function isTransientRetireRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    "isMalformed" in error &&
    error.isMalformed === false &&
    TRANSIENT_RETIRE_REFUSALS.has(error.message)
  );
}

function isRetryableRetirementError(error: unknown): boolean {
  if (error instanceof EndpointDeadlineError || isTransientRetireRefusal(error)) {
    return true;
  }
  if (!(error instanceof Error) || "isMalformed" in error) {
    return false;
  }
  return (
    error.message.includes("daemon connection unavailable") ||
    error.message === "managed command outcome unknown"
  );
}

/**
 * Once an isolated run has already recorded its closed terminal cut and drained
 * every declared `onExit` finalizer, a teardown timeout or in-flight daemon
 * cancellation refusal enters deferred retirement: the parent reads the finished
 * result from the closed cut while `isRetired` stays `false` and `cleanup` stays
 * `"pending"` until process stop is confirmed.
 */
function canDeferRetirement(
  row: Lifetime,
  cut: Cut | undefined,
  options: { readonly isClosedBeforeRetire: boolean; readonly error: unknown },
): boolean {
  if (
    !options.isClosedBeforeRetire ||
    row.fault !== undefined ||
    row.cancelled === true ||
    row.live === undefined ||
    cut?.phase !== "closed"
  ) {
    return false;
  }
  if ((cut.finalizers ?? []).some((entry) => entry.status !== "drained")) {
    return false;
  }
  if (holdsSharedWorkspace(row)) {
    return false;
  }
  return isRetryableRetirementError(options.error);
}

export { canDeferRetirement, EndpointDeadlineError, isRetryableRetirementError };
