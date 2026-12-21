import type { StartKind } from "./_acp-ownership-agent.ts";
import type { FaultKind } from "./_acp-ownership-evidence.ts";

/*
 * What the generated ownership model can do (`_acp-ownership-model.ts`), as data: each operation is something `agy`,
 * Desktop, a launcher, the host or a writer of the runtime folder does. An operation that names a row, a command, a
 * folder or a fault names it by its place in the order the run came to know them; one that names what the run does
 * not have, or that could not happen where the run is, does nothing and is said so in the run's notes.
 */

/** The call ids `agy` uses in a run: the one every prompt is left open on, and another. */
type Call = "b" | "other";
/** The steps a launch is announced at; `agy` names the task of a call after its step. */
const FIRST_STEP = 7;
const LATER_STEP = 8;
const LAST_STEP = 9;
type Step = typeof FIRST_STEP | typeof LATER_STEP | typeof LAST_STEP;
/** How a turn ends over a call still open: Desktop interrupts it and `agy` ends it as cancelled, or `agy` ends it. */
type TurnEnd = "cancel" | "itself";

/** The record a fault is made of. */
type Target =
  | { readonly record: "owner"; readonly folder: number }
  /** The name record of a call's own id, or of the task of a step, in a connection's folder. */
  | { readonly record: "name"; readonly folder: number; readonly of: Call | Step }
  /** The name record of the name a row's record says its launch may be looked up by. */
  | { readonly record: "rowName"; readonly row: number }
  | { readonly record: "row"; readonly row: number }
  | { readonly record: "arrival"; readonly shell: number }
  | { readonly record: "mark"; readonly shell: number };

/** Where a start is held while a record is changed under it, which folder's owner record, and how. */
interface Amid {
  /** Before it adopts the folder, or before it removes it. */
  readonly at: "adoption" | "removal";
  readonly folder: number;
  readonly how: Extract<FaultKind, "refused" | "session" | "lost">;
}

/** What becomes of one record a Stop wrote, when the translator ends part-way (`unwritten`). */
type Kept = "undone" | "kept" | "midway";

type ModelOp =
  /**
   * `agy` draws a use of the call id: a first one, or the next once the one before was answered. It takes the
   * oldest launch announced under its id that still awaits a use.
   */
  | { readonly kind: "open"; readonly call: Call }
  /**
   * The hook is asked about the call at a step, and a real shell runs what it answers. The launch is the newest
   * use's while that use is open. Once the turn has ended over that use it is still its launch, unless the hook was
   * asked early: then it is the next use's, which `agy` has not drawn. Once `agy` has answered that use it is the
   * next use's whenever the hook was asked, since `agy` gives an id to one invocation within a session. One call is
   * one command launch: a use that has its launch takes no other, and a second one under its id is the next use's.
   */
  | {
      readonly kind: "witness";
      readonly call: Call;
      readonly step: Step;
      readonly isEarly: boolean;
      /** The command takes the stop signal, counts it and runs on: only the system can say that it has ended. */
      readonly isStubborn?: boolean;
      /**
       * The launch is laid to the newest use though `agy` has answered it, as one that came late. A named sequence
       * says so, to replay an id used twice; the generator does not draw it.
       */
      readonly isLate?: boolean;
    }
  /**
   * `agy` answers the call's open use as left running, as the task of a step. Of the launches under its id, the one
   * announced at that step is the use's own.
   */
  | { readonly kind: "background"; readonly call: Call; readonly step: Step }
  /** `agy` answers the call's open use as done. */
  | { readonly kind: "end"; readonly call: Call }
  /** `agy` answers the call's open use as failed. */
  | { readonly kind: "fail"; readonly call: Call }
  /**
   * `agy` answers a use of the call that is not its newest: one a turn ended over, while the id's next use is open.
   * The answer bears only the call's id, as every answer does; it is the earlier use's all the same.
   */
  | { readonly kind: "answerPrior"; readonly call: Call; readonly step: Step | "done" }
  /** Desktop's next prompt on the open connection, once its turn has ended: `agy` draws call `b` again. */
  | { readonly kind: "prompt" }
  /**
   * The open connection's turn ends over whatever use is still open on it. Such a use is over for `agy`, which may
   * use its id again: asked early from then on, the hook speaks of the id's next use.
   */
  | { readonly kind: "turnEnd"; readonly by: TurnEnd }
  | { readonly kind: "damage"; readonly target: Target; readonly how: FaultKind }
  | { readonly kind: "repair"; readonly fault: number }
  /** A row of another name lays claim to a command's launch, bound to it or waiting for it. */
  | { readonly kind: "claim"; readonly shell: number; readonly isBound: boolean }
  /** The open connection's folder records a second row under the id of a row of another folder. */
  | { readonly kind: "duplicate"; readonly row: number; readonly shell: number }
  /** The open connection's `agy` dies. */
  | { readonly kind: "lose" }
  /** The conversation goes on in a new `agy`, on a new connection of the same session. */
  | { readonly kind: "reopen" }
  /**
   * The translator ends and its launcher starts another. With `amid`, a folder's owner record is changed while that
   * start is at work on it: after it has read the record, and before it has acted on what it read.
   */
  | { readonly kind: "restart"; readonly start: StartKind; readonly amid?: Amid }
  /** Desktop's Stop of a row. */
  | { readonly kind: "stop"; readonly row: number }
  /** A command's whole group ends on its own. */
  | { readonly kind: "exit"; readonly shell: number }
  /** A translator dies in the middle of a row's Stop, just before its signal is sent or just after. */
  | { readonly kind: "crash"; readonly row: number; readonly at: "beforeSignal" | "afterSignal" }
  /**
   * The translator ends with the row's record saying again what it said before the last Stop wrote it, as when that
   * one write of the Stop's never reached the disk, and the session is resumed. A named sequence plays it; the
   * generator does not draw it.
   */
  | { readonly kind: "revert"; readonly row: number }
  /**
   * A row's Stop is pressed, and the translator then ends with only some of the records that Stop wrote on disk, as
   * when it died between two of its writes, and the session is resumed. `kept` says of each, in the order of their
   * paths, whether it is put back, kept, or kept as it was midway (a stop's mark as its intent): any set of them, and
   * so every prefix of every order of the Stop's writes (`_acp-ownership-reverts.ts`).
   */
  | { readonly kind: "unwritten"; readonly row: number; readonly kept: readonly Kept[] }
  /**
   * What the host says of the launcher from now on: nothing readable for a moment and then the same process again,
   * or another process in its place.
   */
  | { readonly kind: "launcher"; readonly becomes: "unreadOnce" | "replaced" };

export type { Amid, Call, Kept, ModelOp, Step, Target, TurnEnd };
export { FIRST_STEP, LAST_STEP, LATER_STEP };
