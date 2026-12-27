import type { Binding } from "./attempt-lease.types.ts";

export function sameBinding(left: Binding, right: Binding): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.leaseId === right.leaseId &&
    left.generation === right.generation &&
    left.fence === right.fence
  );
}
