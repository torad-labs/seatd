import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import type { Grant } from "./pipe-capability.policy.ts";

function digest(value: unknown): string {
  return Bun.CryptoHasher.hash("sha256", JSON.stringify(value), "hex");
}
function fingerprint(action: PipeAction): string {
  const target = action.targetEntity;
  return digest([
    action.source,
    action.expectedChild,
    action.expectedGeneration,
    action.workId,
    target?.kind,
    target?.id,
    target?.expectedState,
    action.class,
    action.kind,
    action.payload,
  ]);
}
function matchesGrant(grant: Grant, action: PipeAction): boolean {
  const { exact } = grant;
  return (
    grant.sender === action.sender &&
    (exact === undefined || (exact.id === action.id && exact.fingerprint === fingerprint(action)))
  );
}

export { digest, fingerprint, matchesGrant };
