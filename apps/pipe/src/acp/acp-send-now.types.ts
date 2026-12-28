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
type SendNowPair = `${SendNowPhase}:${SendNowPosition}`;
/** The table's rows: what Send now does to a message at a position in a phase. */
type SendNowRows = readonly (readonly [SendNowPair, SendNowDecision])[];

/** Raw order before a press changes the queue; no prompt bodies or computed decisions. */
interface PressQueue {
  readonly queue: readonly (string | { readonly control: string })[];
  readonly taken: string | undefined;
  /** The messages a Stop reached, and those being withdrawn. */
  /** Already promoted messages cannot anchor a returned steer. */
  readonly promoted?: readonly string[];
  readonly stopped: readonly string[];
  readonly withdrawn: readonly string[];
}

export type { PressQueue, SendNowDecision, SendNowPair, SendNowPhase, SendNowPosition, SendNowRows };
