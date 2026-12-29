import type { PipeTarget, PipeTargetSnapshot } from "#kernel/pipe-target.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/** The child a newly admitted inbox message belongs to, or the replacement generation whose fresh target it awaits. */
interface AdmissionTarget {
  readonly target: PipeTarget | undefined;
  readonly targetGeneration: number | undefined;
}

/** A message for whichever program runs once it goes in. */
const ANY_PROGRAM: AdmissionTarget = { target: undefined, targetGeneration: undefined };

function isForAnyProgram({ target, targetGeneration }: AdmissionTarget): boolean {
  return target === undefined && targetGeneration === undefined;
}

interface AdmissionSource {
  readonly seat: SeatName;
  readonly session: { targetSnapshot(seat: SeatName): PipeTargetSnapshot };
}

function admissionTargetOf(state: AdmissionSource): AdmissionTarget {
  const { target, generation, isPending } = state.session.targetSnapshot(state.seat);
  if (isPending) {
    return { target: undefined, targetGeneration: generation };
  }
  return { target, targetGeneration: generation };
}

export type { AdmissionTarget };
export { ANY_PROGRAM, admissionTargetOf, isForAnyProgram };
