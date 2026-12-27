import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { NoScreen, ScreenCapture } from "./screen.types.ts";
import { MAX_CAPTURE_LINES, newestRows } from "./screen-capture.policy.ts";
import { closeScreen, type ScreenRuntime } from "./screen-runtime.service.ts";

/** The newest `lines` rows a seat's process printed, from the text its screen kept when the process ended. */
function frozenCapture(
  runtime: ScreenRuntime,
  target: { readonly seat: SeatName; readonly lines: number },
): Result<ScreenCapture, NoScreen> {
  const kept = runtime.frozen.get(target.seat);
  if (kept === undefined) {
    return err({ kind: "noScreen", seat: target.seat });
  }
  return ok(newestRows(kept, target.lines));
}

/**
 * Plain text of the newest `lines` rows of a seat's scrollback and screen: from its open screen, or, once its process
 * has ended, from what `freezeScreen` kept of it.
 */
export function captureScreen(
  runtime: ScreenRuntime,
  target: { readonly seat: SeatName; readonly lines: number },
): Result<ScreenCapture, NoScreen> {
  const entry = runtime.screens.get(target.seat);
  if (entry === undefined) {
    return frozenCapture(runtime, target);
  }
  const captured = entry.engine.capture(target.lines);
  if (entry.isTruncated) {
    return ok({ text: captured.text, isTruncated: true });
  }
  return ok(captured);
}

/**
 * Ends a seat's screen as its process ended, keeping what the process printed: the newest rows of its scrollback and
 * screen, within the bound a capture has (`MAX_CAPTURE_LINES` rows, 128 KiB), read by `captureScreen` until the seat's
 * name is reaped (the service's `close`). The engine, and the watchers and waiters of the screen, end now as they do
 * on a close, so what a seat holds past its exit is that text and no more.
 */
export function freezeScreen(runtime: ScreenRuntime, seat: SeatName): void {
  const entry = runtime.screens.get(seat);
  if (entry === undefined) {
    return;
  }
  let kept: ScreenCapture | undefined;
  try {
    const captured = entry.engine.capture(MAX_CAPTURE_LINES);
    kept = { text: captured.text, isTruncated: captured.isTruncated || entry.isTruncated };
  } catch (error) {
    runtime.logger.warn("capturing a seat's screen as its process ended threw", { seat, error });
  }
  closeScreen(runtime, seat);
  if (kept !== undefined) {
    runtime.frozen.set(seat, kept);
  }
}
