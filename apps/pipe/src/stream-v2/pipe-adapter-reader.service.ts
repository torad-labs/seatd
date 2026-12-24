import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import type { PipeStreamV2Body, PipeStreamV2Descriptor } from "@seatd/protocol/pipe-stream-v2.types";
import type { PipeReader } from "../adapters-v2/pipe-adapter.port.ts";
import type { DriverResult } from "../adapters-v2/pipe-adapter.types.ts";
import { textReader } from "../adapters-v2/pipe-lines.policy.ts";
import type { ChildSubscriber, OutputCut } from "../pipe/pipe-child-capture.adapter.ts";

interface ReadStream {
  publish(body: PipeStreamV2Body, options: { readonly child: number }): boolean;
  publishAdapterFacts(facts: readonly AdapterFact[], options: { readonly child: number }): boolean;
  /** Told when a workflow lacks a fact in its record. Any other program outlives that. */
  onUnhealthy?(reason: string): void;
}

/**
 * Records what an adapter that only reads says of each program. It hears an output right after the journal has it, so
 * a replay of the recording finds the same facts in the same order. It writes nothing to the program or its caller.
 */
class AdapterReader {
  readonly #reader: PipeReader;
  readonly #stream: ReadStream;

  constructor(reader: PipeReader, stream: ReadStream) {
    this.#reader = reader;
    this.#stream = stream;
  }

  observe(generation: number): ChildSubscriber {
    const program = this.#reader.open(generation);
    const decoders = { stdout: textReader(), stderr: textReader() };
    /** How each output ended: whole, or cut, and then its last line may be half of one. */
    const ends = new Map<PipeStreamV2Descriptor, OutputCut | undefined>();
    const read = (stream: PipeStreamV2Descriptor, bytes?: Uint8Array): void => {
      if (stream === "stdout" || this.#reader.shouldReadStderr) {
        const chunk = decoders[stream].decode(bytes, { stream: bytes !== undefined });
        const isFinal = bytes === undefined;
        this.#record(program.receiveNow({ generation, stream, chunk, isFinal }), stream, generation);
      }
    };
    return {
      output: read,
      endOutput(stream: PipeStreamV2Descriptor, cut?: OutputCut): void {
        ends.set(stream, cut);
        if (ends.size === 2) {
          for (const whole of ["stderr", "stdout"] as const) {
            if (ends.get(whole) === undefined) {
              read(whole);
            }
          }
        }
      },
      incompleteInput(): void {
        // What the program is sent is not read here.
      },
      exited(): void {
        // Both its outputs have ended by then.
      },
    };
  }

  #record({ facts, unread }: DriverResult, stream: PipeStreamV2Descriptor, child: number): void {
    for (const fact of facts) {
      // One that is too large for the journal leaves a gap there.
      if (!this.#stream.publishAdapterFacts([fact], { child })) {
        this.#stream.onUnhealthy?.(`the fact ${fact.name} could not be recorded`);
      }
    }
    if (unread !== undefined) {
      this.#stream.publish({ kind: "gap", reason: "unreadable", stream, detail: unread }, { child });
    }
  }
}

export { AdapterReader };
