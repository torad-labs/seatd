/* The names the Send now table decides by (`acp-send-now.policy.ts`, where each is described). */

type SendNowPhase = "idle" | "busy";
type SendNowPosition =
  | "free"
  | "behind-mode"
  | "behind-waiting-mode-then-hooks"
  | "behind-sent-mode-then-hooks"
  | "hooks-deciding"
  | "behind-message"
  | "taken"
  | "blocked"
  | "not-waiting";
type SendNowDecision = "next" | "next-stop-running" | "next-stop-when-admitted" | "too-late";
/** What Send now does to a message at `position` in `phase`. */
type SendNowDecide = (phase: SendNowPhase, position: SendNowPosition) => SendNowDecision;

export type { SendNowDecide, SendNowDecision, SendNowPhase, SendNowPosition };
