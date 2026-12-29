import { decodeOutputFrameBytes } from "@seatd/protocol/pipe-stream";
import type { PipeStreamV2Descriptor, PipeStreamV2Frame } from "@seatd/protocol/pipe-stream.types";

/** Everything the recorded program wrote to `descriptor`, joined. */
function outputBytesOf(frames: readonly PipeStreamV2Frame[], descriptor: PipeStreamV2Descriptor): Uint8Array {
  const pieces = frames.flatMap((frame) => {
    if (frame.kind === "output" && frame.descriptor === descriptor) {
      return [decodeOutputFrameBytes(frame)];
    }
    return [];
  });
  return new Uint8Array(Bun.concatArrayBuffers(pieces));
}

export { outputBytesOf };
