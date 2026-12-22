import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import { sessionStateFrame } from "./desktop-translator.policy.ts";
import type { DesktopControlHost } from "./desktop-translator.types.ts";
import { controlErrorFrame, controlOkFrame } from "./desktop-translator-replies.policy.ts";
import { turnResultFrame, unrunMessageFrame } from "./desktop-translator-turn.policy.ts";

/* What became of what Desktop asked or sent, told to it once: whatever got no further is said to have not. */

/** A message that went no further ends as one no turn ran, so that Desktop does not wait on it. */
function unrunMessage(host: DesktopControlHost, uuid: string, error: string): string {
  host.pendingInputs.delete(uuid);
  host.answeredInputs.add(uuid);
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

/**
 * The program is gone, so what it had of Desktop's will get no other answer: the open turn ends here, and so does
 * every message no turn took. One it gave back to be run later is still to be answered, unless it has no successor.
 */
function endAbandoned(
  host: DesktopControlHost,
  end: { readonly error: string; readonly hasSuccessor: boolean },
): string[] {
  const frames: string[] = [];
  const { activeTurn } = host;
  if (activeTurn !== undefined) {
    frames.push(
      turnResultFrame({
        sessionId: host.sessionId,
        uuid: host.nextUuid(),
        userMessageUuid: activeTurn.opener ?? undefined,
        status: "lost",
        reply: null,
        detail: end.error,
        tokens: host.tokens,
        spendUsd: host.spendUsd,
        contextTokens: host.contextTokens,
      }),
      sessionStateFrame(host.sessionId, "idle", { uuid: host.nextUuid() }),
    );
    host.activeTurn = undefined;
  }
  for (const { uuid, isInTurn, isRequeued } of [...host.pendingInputs.values()]) {
    if (isInTurn) {
      host.pendingInputs.delete(uuid);
    } else if (!(isRequeued && end.hasSuccessor)) {
      frames.push(unrunMessage(host, uuid, end.error));
    }
  }
  return frames;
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

export { endAbandoned, handleDesktopControlOutcome, refusePendingControls };
