/*
 * The invariants the session model checks over a run's trace: the protocol ones (`_acp-session-model-checks.ts`)
 * and the data-flow ones, from Desktop to `agy` and back (`_acp-session-flow-checks.ts`,
 * `_acp-session-outcome-checks.ts`, `_acp-session-text-checks.ts`, `_acp-session-read-checks.ts`,
 * `_acp-session-give-back-checks.ts`), and the model picker's
 * (`_acp-session-config-checks.ts`). A violation names its invariant, a subject (the
 * Desktop subtype, agent method, frame or kind of message it concerns) and what it is about (the request id, message
 * uuid or text), so a known one can be excused for the one request or message it concerns and any other still fails.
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
  "Desktop was last told the session is idle once it has ended",
  "every prompt agy is given carries a message Desktop sent",
  "every Desktop message reaches agy, unless Desktop withdrew it",
  "a withdrawn message never reaches agy",
  "a message a Stop reached before agy was given it never reaches agy",
  "a message a Stop reached while agy was idle gets one result saying it was stopped",
  "a Stop during a turn ends it: its message is not given to agy again, and its result says stopped if agy was lost",
  "a steered message agy refused in a turn a Stop ended is answered once as stopped and never given to agy again",
  "a message reaches agy again only after agy refused or lost it, or was stopped before reading it",
  "a message agy let go of unread is given to agy again",
  "a message is given again only on new evidence, never to an agy that let it go unread twice",
  "messages first reach agy in the order Desktop sent them",
  "a person's message that can join the running turn is given to agy before that turn ends",
  "a message sent after a change of model, effort or mode reaches agy only once agy was given that change",
  "a Send now answered applied takes effect in the turn it was pressed in",
  "each Desktop turn ends with one result, naming the message that opened it",
  "Desktop is told a message could not run only when agy could not start",
  "a message agy refused or lost is given to it again, or its turn's result is an error",
  "a turn agy stopped ends with an error result, as Claude Code's does",
  "a turn agy finished ends with a success result",
  "a turn's result comes only once agy has answered every prompt of the turn",
  "a message agy was lost holding is given again only if none of its turn's work reached Desktop",
  "a person's steered message is echoed to Desktop only after agy's read of it, and before the turn's result",
  "every text agy streams reaches Desktop once, in order",
  "Desktop is never given stop_reason end_turn while a turn stays open",
  "a model agy's roster offers is taken whenever agy can be started",
  "what Desktop is shown names the model agy holds",
  "once a model is taken, what Desktop is shown names it",
  "no answer claims a model or an effort agy refused or does not hold",
  "a refused change's error carries agy's own reason",
] as const;
type Invariant = (typeof INVARIANTS)[number];

interface Violation {
  readonly invariant: Invariant;
  readonly subject: string;
  /** The request id, message uuid or text the violation concerns. */
  readonly about?: string | undefined;
}

export type { Invariant, Violation };
export { INVARIANTS };
