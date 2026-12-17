/* The names the Send now table decides by (`acp-send-now.policy.ts`, where each is described). */

type SendNowPhase = "idle" | "busy";
type SendNowPosition =
  | "free"
  | "behind-mode"
  | "behind-waiting-mode-then-hooks"
  | "behind-sent-mode-then-hooks"
  | "hooks-deciding"
  | "behind-message"
  | "behind-taken"
  | "taken"
  | "blocked"
  | "not-waiting";
type SendNowDecision = "next" | "next-stop-running" | "next-stop-when-admitted" | "too-late";
type SendNowPair = `${SendNowPhase}:${SendNowPosition}`;
/** The table's rows: what Send now does to a message at a position in a phase. */
type SendNowRows = readonly (readonly [SendNowPair, SendNowDecision])[];

export type { SendNowDecision, SendNowPair, SendNowPhase, SendNowPosition, SendNowRows };
