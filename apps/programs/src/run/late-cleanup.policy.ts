import type { Lifetime } from "./lifetime.types.ts";
import { DaemonRefusal } from "./managed.adapter.ts";
import type { Cut } from "./reactions.types.ts";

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

function isLateTeardownTimeout(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof DaemonRefusal) {
    return false;
  }
  return (
    error.message === "Endpoint deadline elapsed" || error.message.startsWith("No settlement receipt for ")
  );
}

/**
 * Once an isolated run has already recorded its closed terminal cut and drained
 * every declared `onExit` finalizer, a slow process/scope teardown after proof
 * must not overwrite the recorded result with a settlement failure.
 */
function canPreserveFinishedResult(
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
  return isLateTeardownTimeout(options.error);
}

export { canPreserveFinishedResult };
