/*
 * The phase of the translator's Desktop turn, and what moves it. `idle`: no turn is open. `running`: a turn is open and
 * what `agy` streams is drawn into it. `finalizing`: the turn's end has begun (`agy` replied, or its prompt was
 * answered) and Desktop has not yet been told it ended; nothing more is drawn into it. Every phase names its next
 * phase for every event, so no caller decides a phase of its own.
 */

type TurnPhase = "idle" | "running" | "finalizing";

/**
 * - `began`: a prompt was given to `agy`, or a turn a hook blocked is being drawn.
 * - `replied`: `agy`'s reply ends the Desktop turn while background work holds its prompt open.
 * - `answered`: `agy` answered the prompt, and the turn's end is being written.
 * - `told-ended`: Desktop was told the turn ended.
 * - `lost`: `agy` was lost mid-turn, and is opened again to be given the prompt once more.
 * - `ended`: the turn is over, however it went: finished, aborted, failed or drawn whole.
 */
type TurnEvent = "began" | "replied" | "answered" | "told-ended" | "lost" | "ended";

const TURN_TABLE: Readonly<Record<TurnPhase, Readonly<Record<TurnEvent, TurnPhase>>>> = {
  idle: {
    began: "running",
    replied: "idle",
    answered: "finalizing",
    "told-ended": "idle",
    lost: "idle",
    ended: "idle",
  },
  running: {
    began: "running",
    replied: "finalizing",
    answered: "finalizing",
    "told-ended": "running",
    lost: "idle",
    ended: "idle",
  },
  finalizing: {
    began: "running",
    replied: "finalizing",
    answered: "finalizing",
    "told-ended": "idle",
    lost: "finalizing",
    ended: "idle",
  },
};

function turnPhaseAfter(phase: TurnPhase, event: TurnEvent): TurnPhase {
  return TURN_TABLE[phase][event];
}

/** The phase two flags spell: a running turn is never finalizing at the same time. */
function turnPhaseOf(flags: {
  readonly isTurnRunning: boolean;
  readonly isFinalizingTurn: boolean;
}): TurnPhase {
  if (flags.isTurnRunning) {
    return "running";
  }
  if (flags.isFinalizingTurn) {
    return "finalizing";
  }
  return "idle";
}

export type { TurnEvent, TurnPhase };
export { turnPhaseAfter, turnPhaseOf };
