/** What the program has said so far: whole blocks, and the block being written. */
interface Reply {
  text: string;
  partial: string;
}
interface ActiveTurn extends Reply {
  id: string;
  turn: string;
  opener: string | null;
  contributors: string[];
  stops: string[];
  /** Nobody can say that the result which ends it is its own. */
  isAmbiguous: boolean;
  /** Another answer was given while it ran, so what was heard may be of either. */
  isMixed: boolean;
}
/** Said before anything told which message it answers. */
interface Unbound extends Reply {
  candidates: Set<string>;
}

export type { ActiveTurn, Unbound };
