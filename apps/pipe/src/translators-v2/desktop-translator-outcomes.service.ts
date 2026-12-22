import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import type { DesktopControlHost } from "./desktop-translator.types.ts";
import { controlErrorFrame, controlOkFrame } from "./desktop-translator-replies.policy.ts";
import { unrunMessageFrame } from "./desktop-translator-turn.policy.ts";

/* What became of what Desktop asked or sent, told to it once: whatever got no further is said to have not. */

/** A message that went no further ends as one no turn ran, so that Desktop does not wait on it. */
function unrunMessage(host: DesktopControlHost, uuid: string, error: string): string {
  host.pendingInputs.delete(uuid);
  return unrunMessageFrame(host.sessionId, { uuid, error }, { uuid: host.nextUuid() });
}

/** A `/clear` that will not happen ends as any message no turn ran. */
function refusedClear(host: DesktopControlHost, error: string): string[] {
  const { pendingClear } = host;
  if (pendingClear === undefined) {
    return [];
  }
  host.pendingClear = undefined;
  return [unrunMessage(host, pendingClear.uuid, error)];
}

/** Everything Desktop asked that has no answer yet is answered, as nobody will answer it later. */
function refusePendingControls(host: DesktopControlHost, error: string): string[] {
  const frames: string[] = [];
  for (const { requestId, subtype } of host.pendingControls.values()) {
    if (subtype !== "clear") {
      frames.push(controlErrorFrame(requestId, error));
    }
  }
  host.pendingControls.clear();
  return [...frames, ...refusedClear(host, error)];
}

function handleDesktopControlOutcome(
  host: DesktopControlHost,
  receipt: Pick<ActionReceipt, "id" | "outcome" | "reason" | "detail">,
): string[] {
  const error = receipt.detail ?? receipt.reason ?? receipt.outcome;
  if (receipt.outcome === "refused" && host.pendingInputs.has(receipt.id)) {
    return [unrunMessage(host, receipt.id, error)];
  }
  const pending = host.pendingControls.get(receipt.id);
  if (pending === undefined || (receipt.outcome !== "applied" && receipt.outcome !== "refused")) {
    return [];
  }
  host.pendingControls.delete(receipt.id);
  const isFailed = receipt.outcome === "refused";
  if (pending.subtype === "clear") {
    if (isFailed) {
      return refusedClear(host, error);
    }
    return [];
  }
  if (isFailed) {
    return [controlErrorFrame(pending.requestId, error)];
  }
  if (pending.subtype === "set_model" && pending.requestedValue !== undefined) {
    host.model = pending.requestedValue;
    return [controlOkFrame(pending.requestId, { model: host.model })];
  }
  if (pending.subtype === "set_effort" && pending.requestedValue !== undefined) {
    host.effort = pending.requestedValue;
    return [controlOkFrame(pending.requestId, { effortLevel: host.effort })];
  }
  return [controlOkFrame(pending.requestId)];
}

export { handleDesktopControlOutcome, refusePendingControls };
