import type { CallbackIssue, Observation } from "./operation.types.ts";
import { wireNames } from "./operation-keys.policy.ts";

type Failure = Extract<Observation, { kind: "unavailable" }>;
type Reason = Failure["reason"] | CallbackIssue;

/** Only the layer that actually made a decision can own a refusal. */
const failureSources: Readonly<Record<Reason, string>> = {
  [wireNames.reviewBlocked]: "desktop_block",
  [wireNames.reviewCancelled]: "desktop_cancel",
  [wireNames.reviewError]: "desktop_error",
  [wireNames.reviewTimeout]: "desktop_timeout",
  [wireNames.reviewMissing]: "review_context",
  [wireNames.reviewDisconnected]: "review_disconnect",
  [wireNames.reviewInvalid]: "review_format",
  [wireNames.reviewAsync]: "review_deferred",
  additionalContext: "prompt_context",
  updatedInput: "tool_edit",
  updatedPermissions: "permission_edit",
  [wireNames.partialAnswer]: "incomplete_card",
  [wireNames.malformedQuestion]: "bad_question",
  [wireNames.hostOnly]: "host_route",
  [wireNames.internalOnly]: "transport_gap",
  [wireNames.launchOnly]: "launch_scope",
  [wireNames.scopeMismatch]: "scope",
  [wireNames.noTransport]: "transport_gap",
  unverified: "translation_gap",
  [wireNames.separateInterface]: "transport_gap",
  unsupported: "translation_gap",
  isolated: "isolated",
  invalid: "malformed",
  expired: "expired_address",
  unavailable: "missing_evidence",
  busy: "busy_route",
  uncertain: "unknown_outcome",
  [wireNames.handoffClosed]: "unsent",
  [wireNames.ioError]: "failed_io",
};

const descriptions: Record<(typeof failureSources)[Reason], string> = {
  [wireNames.desktopBlock]: "Desktop blocked this review.",
  [wireNames.desktopCancel]: "Desktop cancelled this request.",
  [wireNames.desktopTimeout]: "Desktop reported a callback timeout. No decision was received.",
  [wireNames.desktopError]: "Desktop returned a callback error. No decision was received.",
  [wireNames.reviewContext]: "Missing callback context. No review was requested.",
  [wireNames.reviewDisconnect]: "The review connection closed without a decision.",
  [wireNames.reviewFormat]: "The reply does not match this review.",
  [wireNames.reviewDeferred]: "An asynchronous reply supplied no final decision on this channel.",
  [wireNames.promptContext]:
    "This hook has no matching prompt address for additionalContext. No context was added.",
  [wireNames.toolEdit]: "This tool channel cannot apply updatedInput. The original input was not authorized.",
  [wireNames.permissionEdit]:
    "This channel cannot apply updatedPermissions. No permission settings were changed.",
  [wireNames.incompleteCard]: "Only the supplied answers are available for this question.",
  [wireNames.badQuestion]: "The native question did not include a displayable question or options.",
  [wireNames.hostRoute]: "This action belongs to the host. No host decision was received.",
  [wireNames.transportGap]: "This connection has no matching command channel.",
  [wireNames.launchScope]: "Only launch-time translation is available on this connection.",
  scope: "The operation or target does not match this route.",
  [wireNames.translationGap]: "No verified translation is available for this operation.",
  isolated: "This test stopped before external I/O.",
  malformed: "Invalid input or address.",
  [wireNames.expiredAddress]: "No matching live reply address or task.",
  [wireNames.missingEvidence]: "Missing target, callback or owner evidence.",
  [wireNames.busyRoute]: "No writable route for this operation right now.",
  [wireNames.unknownOutcome]: "The outcome is unknown. Do not replay.",
  unsent: "Connection closed before the command could enter the adapter.",
  [wireNames.failedIo]: "I/O failed before confirmation.",
};
function failureMessage(reason: Reason): string {
  return `seatd [${reason}] ${descriptions[failureSources[reason]]}`;
}

function failureOwner(reason: Reason): "originating_endpoint" | "seatd" {
  if (failureSources[reason].startsWith("desktop_")) {
    return "originating_endpoint";
  }
  return "seatd";
}

export { failureMessage, failureOwner, failureSources };
