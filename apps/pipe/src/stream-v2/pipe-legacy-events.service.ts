import {
  PIPE_EVENT_CHUNK_BYTES,
  type PipeEventBody,
  type PipeEventStream,
} from "@seatd/protocol/pipe-events";
import type { ChildSubscriber, OutputCut } from "../pipe/pipe-child-capture.adapter.ts";
import type { ChildExit } from "../pipe/pipe-run.types.ts";

/** Pipe Events v1 is a projection of the raw reads and completed writes, not of the journal's lines. */
function pipeEventsOf(
  publish: (body: PipeEventBody) => void,
): (child: number, pid: number) => ChildSubscriber {
  return (child: number, pid: number): ChildSubscriber => {
    publish({ kind: "started", child, pid });
    const bytes = (stream: PipeEventStream, chunk: Uint8Array): void => {
      for (let offset = 0; offset < chunk.length; offset += PIPE_EVENT_CHUNK_BYTES) {
        const base64 = chunk.subarray(offset, offset + PIPE_EVENT_CHUNK_BYTES).toBase64();
        publish({ kind: "data", child, stream, base64 });
      }
    };
    return {
      input: (chunk: Uint8Array): void => bytes("stdin", chunk),
      output: bytes,
      incompleteInput: () => publish({ kind: "incomplete", child, stream: "stdin" }),
      endOutput(stream: PipeEventStream, cut?: OutputCut): void {
        if (cut !== undefined) {
          publish({ kind: "incomplete", child, stream });
        }
      },
      exited({ code, signal }: ChildExit): void {
        publish({ kind: "exited", child, code: code ?? null, signal: signal ?? null });
      },
    };
  };
}

export { pipeEventsOf };
