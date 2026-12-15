/*
 * The invariants the session model checks over a run's trace: the protocol ones (`_acp-session-model-checks.ts`)
 * and the data-flow ones, from Desktop to `agy` and back (`_acp-session-flow-checks.ts`). A violation names its
 * invariant and a subject (the Desktop subtype, agent method, frame or kind of message it concerns), so a known one
 * can be named as an exception and any other still fails.
 */

const INVARIANTS = [
  "a Desktop control request is answered at most once",
  "a Desktop control request is answered by the end",
  "no answer names a request Desktop never sent",
  "an agent request is answered at most once",
  "an agent request is answered by the end",
  "every frame Desktop is sent is in the contract",
  "every control request sent to Desktop has an id of its own",
  "the session settles after its input closes, without rejecting",
  "nothing is written after the session settles",
  "every prompt agy is given carries a message Desktop sent",
  "every Desktop message reaches agy, unless Desktop withdrew it",
  "a withdrawn message never reaches agy",
  "a message reaches agy again only after agy refused or lost it",
  "messages first reach agy in the order Desktop sent them",
  "each Desktop turn ends with one result, naming the message that opened it",
  "a message agy lost is sent again, or its turn's result says it failed",
  "every text agy streams reaches Desktop once, in order",
] as const;
type Invariant = (typeof INVARIANTS)[number];

interface Violation {
  readonly invariant: Invariant;
  readonly subject: string;
}

export type { Invariant, Violation };
export { INVARIANTS };
