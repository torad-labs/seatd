import type { Clock } from "#kernel/clock.port.ts";
import type { SeatInputRefused } from "#kernel/input-refusal.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ScreenObserver } from "./screen-observer.port.ts";
import type { SeatKeyboard } from "./seat-keyboard.port.ts";
import type { InputLine } from "./submit.types.ts";
import type { EntryView } from "./turn-entry.types.ts";
import type { TurnScreen } from "./turn-screen.port.ts";

const encoder = new TextEncoder();

/** Resolves when the frame changes or the next tick is due; false when the seat went away. */
export async function nextTick(
  deps: Pick<InputWatchDeps, "clock"> & { readonly screen: ScreenObserver },
  wait: { readonly seat: SeatName; readonly waiting: Waiting },
): Promise<boolean> {
  const { seat, waiting } = wait;
  const { clock, screen } = deps;
  const remaining = waiting.deadlineMs - clock.monotonicMs();
  if (remaining <= 0) {
    return true;
  }
  const stop = new AbortController();
  const timer = clock.setTimer(Math.min(waiting.pollMs, remaining), () => stop.abort());
  const changed = await screen.waitForChange(seat, { signal: stop.signal });
  clock.clearTimer(timer);
  return changed.ok || changed.error.kind === "cancelled";
}

/** What a loop that types into a seat and watches its input line needs: the closed loop's and the turn entry's. */
export interface InputWatchDeps {
  /** Types without taking the seat's input turn: the loop's caller holds that turn already. */
  readonly keyboard: SeatKeyboard;
  readonly screen: TurnScreen;
  readonly clock: Clock;
}

/** One wait a machine asked for: its deadline on the monotonic clock, and whether it has looked yet. */
export interface Waiting {
  readonly deadlineMs: number;
  readonly pollMs: number;
  hasLooked: boolean;
}

/** What the keyboard's answer to a send is as a machine reads it. */
export type SentInput = { readonly kind: "bytesSent" } | { readonly kind: "seatGone" };

/** What a wait on the screen ends in. */
export type ObservedInput =
  | { readonly kind: "observed"; readonly inputLine: InputLine; readonly view: EntryView }
  | { readonly kind: "deadline"; readonly inputLine: InputLine; readonly view: EntryView }
  | { readonly kind: "seatGone" };

/**
 * Types and says what the terminal did: took the keys, the seat is gone, or the seat lives and its terminal refused
 * them. A loop that must tell the last two apart to its caller uses this.
 */
export function typeKeys(
  deps: Pick<InputWatchDeps, "keyboard">,
  to: { readonly seat: SeatName; readonly keys: string },
): SentInput | SeatInputRefused {
  const sent = deps.keyboard.sendBytes(to.seat, encoder.encode(to.keys));
  if (sent.ok) {
    return { kind: "bytesSent" };
  }
  if (sent.error.kind === "inputRefused") {
    return sent.error;
  }
  return { kind: "seatGone" };
}

/**
 * Types for a machine that knows only that the keys went or the seat is gone, so a refusal reads as gone to it. The
 * turn entry's caller wraps its keyboard to see refusals itself (`turn-entry-bridge.ts`).
 */
export function sendKeys(
  deps: InputWatchDeps,
  to: { readonly seat: SeatName; readonly keys: string },
): SentInput {
  const typed = typeKeys(deps, to);
  if (typed.kind === "inputRefused") {
    return { kind: "seatGone" };
  }
  return typed;
}

export function startWaiting(
  deps: Pick<InputWatchDeps, "clock">,
  wait: { readonly timeoutMs: number; readonly pollMs: number },
): Waiting {
  return { deadlineMs: deps.clock.monotonicMs() + wait.timeoutMs, pollMs: wait.pollMs, hasLooked: false };
}

/**
 * The next reading of the input line in a wait: at once the first time, as the legacy checks before it sleeps
 * (`submit/ClosedLoop.kt:67-71`), then on each frame change or poll tick, and once more at the deadline.
 */
export async function observeInput(
  deps: InputWatchDeps,
  wait: { readonly seat: SeatName; readonly waiting: Waiting },
): Promise<ObservedInput> {
  const { seat, waiting } = wait;
  if (waiting.hasLooked && !(await nextTick(deps, wait))) {
    return { kind: "seatGone" };
  }
  waiting.hasLooked = true;
  const reading = deps.screen.readInputLine(seat);
  const view = deps.screen.readEntryView(seat);
  if (!(reading.ok && view.ok)) {
    return { kind: "seatGone" };
  }
  if (deps.clock.monotonicMs() >= waiting.deadlineMs) {
    return { kind: "deadline", inputLine: reading.value, view: view.value };
  }
  return { kind: "observed", inputLine: reading.value, view: view.value };
}
