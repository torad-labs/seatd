import type { PipeTarget } from "#kernel/pipe-target.ts";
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

interface AdmissionSnapshot {
  readonly target: PipeTarget | undefined;
  readonly generation: number;
  readonly isPending: boolean;
}

interface AdmissionSource {
  readonly seat: SeatName;
  readonly session: {
    target?(seat: SeatName): PipeTarget | undefined;
    isTargetPending?(seat: SeatName): boolean;
    targetSnapshot?(seat: SeatName): AdmissionSnapshot;
  };
}

function admissionTargetOf(state: AdmissionSource): AdmissionTarget {
  const snapshot = state.session.targetSnapshot?.(state.seat);
  if (snapshot !== undefined) {
    if (snapshot.isPending) {
      return { target: undefined, targetGeneration: snapshot.generation };
    }
    return { target: snapshot.target, targetGeneration: snapshot.generation };
  }
  if (state.session.isTargetPending?.(state.seat) === true) {
    return { target: undefined, targetGeneration: undefined };
  }
  return { target: state.session.target?.(state.seat), targetGeneration: undefined };
}

export type { AdmissionTarget };
export { ANY_PROGRAM, admissionTargetOf, isForAnyProgram };
