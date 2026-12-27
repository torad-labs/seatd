import { buildAttachOutputFrame } from "@seatd/protocol/frame-builders";
import { encodeFrame, type FrameTooLargeFailure } from "@seatd/protocol/frame-codec";
import { MAX_FRAME_BYTES } from "@seatd/protocol/limits";
import type { ViewportInput, ViewportPaintPhase } from "@seatd/protocol/viewport-input";
import { splitByJsonBytes } from "#kernel/json-string-bytes.ts";
import { err, ok, type Result } from "#kernel/result.ts";

const encoder = new TextEncoder();

/**
 * A stretch of a seat's terminal text as the attach output frames that carry it, in order, each
 * within one frame (`MAX_FRAME_BYTES`). Text that fits is one frame, the common case. Longer text is
 * cut between code points, so a dense PTY read or a large viewport paint streams across frames
 * instead of failing to encode and costing the connection.
 *
 * Joining the frames' `data` gives the text back. Output frames already cut the terminal stream at
 * arbitrary points, so a client renders the pieces as it renders any two chunks in a row, and the
 * frame shape stays protocol 1's. The legacy refused such a frame (`server/Framing.kt:61-63`).
 */
export function encodeOutputFrames(
  seat: string,
  text: string,
  options?: { readonly viewportInput: ViewportInput | undefined },
): Result<readonly Uint8Array[], FrameTooLargeFailure> {
  const viewportInput = options?.viewportInput;
  let complete: { readonly viewportPaint?: ViewportPaintPhase } = {};
  if (viewportInput !== undefined) {
    complete = { viewportPaint: "complete" };
  }
  const whole = encodeFrame(buildAttachOutputFrame(seat, text, { viewportInput, ...complete }));
  if (whole.ok) {
    return ok([whole.value]);
  }
  const envelopeBytes = encoder.encode(
    JSON.stringify(buildAttachOutputFrame(seat, "", { viewportInput, ...complete })),
  ).byteLength;
  const frames: Uint8Array[] = [];
  const pieces = [...splitByJsonBytes(text, MAX_FRAME_BYTES - envelopeBytes)];
  for (const [index, piece] of pieces.entries()) {
    let input: ViewportInput | undefined;
    let viewportPaint: ViewportPaintPhase | undefined;
    if (viewportInput !== undefined && index === 0) {
      viewportPaint = "start";
    }
    if (index === pieces.length - 1) {
      input = viewportInput;
      if (viewportInput !== undefined) {
        viewportPaint = "end";
      }
    }
    let phase: { readonly viewportPaint?: ViewportPaintPhase } = {};
    if (viewportPaint !== undefined) {
      phase = { viewportPaint };
    }
    const encoded = encodeFrame(buildAttachOutputFrame(seat, piece, { viewportInput: input, ...phase }));
    if (!encoded.ok) {
      return err(encoded.error);
    }
    frames.push(encoded.value);
  }
  return ok(frames);
}
