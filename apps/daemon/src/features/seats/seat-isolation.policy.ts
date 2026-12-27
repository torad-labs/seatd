import type { IsolationStatus, IsolationSummary } from "#kernel/isolation.ts";
import { type SeatState, UNOBSERVED_EXIT } from "./seat.types.ts";
import type { Resource, RetirementEvidence } from "./seat-isolation.types.ts";

// Losing sight of the leader is enough to end an episode, but not proof that its files are idle.
function retirementEvidence(state: Extract<SeatState, { kind: "settled" | "stuck" }>): RetirementEvidence {
  if (state.exit === UNOBSERVED_EXIT) {
    return "exit_unconfirmed";
  }
  if (state.kind === "stuck") {
    return "scope_unconfirmed";
  }
  return "confirmed";
}

function summaryOf(record: Resource): IsolationSummary {
  const { mode, resourceId, profile, cleanupStatus, reason } = record;
  const extra: { profile?: string; reason?: string } = {};
  if (profile !== undefined) {
    extra.profile = profile;
  }
  if (reason !== undefined) {
    extra.reason = reason;
  }
  return { ...extra, mode, resourceId, cleanupStatus };
}
// Explicit projection: never expose the executable, operator paths, gateway or host environment.
function publicStatus(record: Resource): IsolationStatus {
  const {
    launchSeat,
    currentSeat,
    episodeId,
    lifecycleState,
    providerPhase,
    hasConfirmedProviderReadiness,
    createdAtMs,
    updatedAtMs,
    reclaimedAtMs,
  } = record;
  const fields: { currentSeat?: string; episodeId?: number; providerPhase?: string; reclaimedAtMs?: number } =
    {};
  if (currentSeat !== undefined) {
    fields.currentSeat = currentSeat;
  }
  if (episodeId !== undefined) {
    fields.episodeId = episodeId;
  }
  if (providerPhase !== undefined) {
    fields.providerPhase = providerPhase;
  }
  if (reclaimedAtMs !== undefined) {
    fields.reclaimedAtMs = reclaimedAtMs;
  }
  return {
    ...fields,
    ...summaryOf(record),
    launchSeat,
    lifecycleState,
    hasConfirmedProviderReadiness,
    createdAtMs,
    updatedAtMs,
  };
}

const REASONS = new Set([
  "driver_operation_pending",
  "cleanup_error",
  "ownership_mismatch",
  "unsafe_workspace",
  "unsafe_parent",
  "workspace_remains",
  "gateway_not_authenticated",
  "gateway_unhealthy",
  "policy_lint_failed",
  "name_collision",
  "absence_unconfirmed",
  "policy_changed",
  "provider_unavailable",
  "provider_timeout",
  "delete_failed",
  "sandbox_remains",
  "deletion_unconfirmed",
  "unknown_phase",
  "scope_unconfirmed",
  "invalid_provisioning",
]);
function isolationReason(error: unknown): string {
  if (error instanceof Error && REASONS.has(error.message)) {
    return error.message;
  }
  return "verification_failed";
}

export { isolationReason, publicStatus, retirementEvidence, summaryOf };
