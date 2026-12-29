/** What the program has said so far: whole blocks, and the block being written. */
interface Reply {
  text: string;
  partial: string;
}
interface ActiveTurn extends Reply {
  id: string;
  turn: string;
  opener: string | null;
  /**
   * The messages of the program's own that this turn answers: a turn nobody's input opened is one a plugin or the
   * program itself began, and its lines and its result name that message.
   */
  own: readonly string[];
  contributors: string[];
  stops: string[];
  /** Nobody can say that the result which ends it is its own. */
  isAmbiguous: boolean;
  /** Another answer was given while it ran, so what was heard may be of either. */
  isMixed: boolean;
  /** Another turn took what was said before this one was known to have begun, and it may have been this one's. */
  isRobbed: boolean;
}
/** Said before anything told which message it answers. */
interface Unbound extends Reply {
  candidates: Set<string>;
}

export type { ActiveTurn, Unbound };
