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

/**
 * Once an isolated run has already recorded its closed terminal cut and drained
 * every declared `onExit` finalizer, a teardown timeout enters deferred retirement:
 * the parent reads the finished result from the closed cut while `isRetired` stays
 * `false` and `cleanup` stays `"pending"` until process stop is confirmed.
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
  return options.error instanceof EndpointDeadlineError;
}

export { canDeferRetirement, EndpointDeadlineError };
