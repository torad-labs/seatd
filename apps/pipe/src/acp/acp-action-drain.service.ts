import { TRANSLATOR_DRAIN } from "../translator-drain.policy.ts";
import type { JsonRecord } from "./acp.types.ts";
import { controlOk } from "./acp-control-frames.policy.ts";

interface DrainOwner {
  drainRequests?: string[];
  readonly deps: { writeLine(frame: JsonRecord): void };
}

/** Not a queued control: it cannot block permission, status or withdrawal controls while work finishes. */
function holdDrain(
  state: DrainOwner,
  requestId: string,
  request: JsonRecord,
  selection: { canInterrupt(): boolean; sealInbox?(): void },
): boolean {
  if (request.subtype !== TRANSLATOR_DRAIN) {
    return false;
  }
  if (request.canInterrupt === true && selection.canInterrupt()) {
    selection.sealInbox?.();
    state.deps.writeLine(controlOk(requestId, { interruptible: true }));
    return true;
  }
  state.drainRequests ??= [];
  state.drainRequests.push(requestId);
  return true;
}

/** Called by the serialized action runner, after its final action and all that action's output. */
function answerDrains(state: DrainOwner, sealInbox?: () => void): void {
  if (state.drainRequests === undefined || state.drainRequests.length === 0) {
    return;
  }
  sealInbox?.();
  for (const id of state.drainRequests.splice(0)) {
    state.deps.writeLine(controlOk(id, { drained: true }));
  }
}

export { answerDrains, holdDrain };
