import type { CallbackIssue, Observation } from "./operation.types.ts";

type Failure = Extract<Observation, {kind:"unavailable"}>;
type Reason = Failure["reason"] | CallbackIssue;

/** Only the layer that actually made a decision can own a refusal. */
const failureSources = {
  review_blocked: "desktop_block",
  review_cancelled: "desktop_cancel",
  review_error: "desktop_error",
  review_missing: "review_context",
  review_disconnected: "review_disconnect",
  review_invalid: "review_format",
  review_async: "review_deferred",
  updatedInput: "tool_edit",
  updatedPermissions: "permission_edit",
  partial_answer: "incomplete_card",
  malformed_question: "bad_question",
  host_only: "host_route",
  internal_only: "transport_gap",
  launch_only: "launch_scope",
  scope_mismatch: "scope",
  no_transport: "transport_gap",
  unverified: "translation_gap",
  separate_interface: "transport_gap",
  unsupported: "translation_gap",
  isolated: "isolated",
  invalid: "malformed",
  expired: "expired_address",
  unavailable: "missing_evidence",
  busy: "busy_route",
  uncertain: "unknown_outcome",
  io_error: "failed_io",
} as const satisfies Record<Reason,string>;

const descriptions: Record<(typeof failureSources)[Reason],string> = {
  desktop_block: "Desktop blocked this review.",
  desktop_cancel: "Desktop cancelled this request.",
  desktop_error: "Desktop returned a callback error. No decision was received.",
  review_context: "Missing callback context. No review was requested.",
  review_disconnect: "The review connection closed without a decision.",
  review_format: "The reply does not match this review.",
  review_deferred: "An asynchronous reply supplied no final decision on this channel.",
  tool_edit: "This tool channel cannot apply updatedInput. The original input was not authorized.",
  permission_edit: "This channel cannot apply updatedPermissions. No permission settings were changed.",
  incomplete_card: "Only the supplied answers are available for this question.",
  bad_question: "The native question did not include a displayable question or options.",
  host_route: "This action belongs to the host. No host decision was received.",
  transport_gap: "This connection has no matching command channel.",
  launch_scope: "Only launch-time translation is available on this connection.",
  scope: "The operation or target does not match this route.",
  translation_gap: "No verified translation is available for this operation.",
  isolated: "This test stopped before external I/O.",
  malformed: "Invalid input or address.",
  expired_address: "No matching live reply address or task.",
  missing_evidence: "Missing target, callback or owner evidence.",
  busy_route: "No writable route for this operation right now.",
  unknown_outcome: "The outcome is unknown. Do not replay.",
  failed_io: "I/O failed before confirmation.",
};
function failureMessage(reason: Reason): string {
  return "seatd ["+reason+"] "+descriptions[failureSources[reason]];
}

function failureOwner(reason:Reason):"originating_endpoint"|"seatd"{
  return failureSources[reason].startsWith("desktop_")?"originating_endpoint":"seatd";
}
export {failureSources,failureMessage,failureOwner};
