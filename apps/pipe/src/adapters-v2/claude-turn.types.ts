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
  isAmbiguous: boolean;
}
/** Said before anything told which message it answers. */
interface Unbound extends Reply {
  candidates: Set<string>;
}

export type { ActiveTurn, Unbound };
