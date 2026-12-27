import type { Contract } from "./program-data.types.ts";

/** Alternatives are separate authorized terminal events, not a waiver of any monitor or duty. */
function isProofEvent(contract: Contract | undefined, event: string): boolean {
  return (
    contract !== undefined &&
    (event === contract.proof || contract.proofAlternatives?.includes(event) === true)
  );
}

export { isProofEvent };
