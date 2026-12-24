import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import type { PipeStreamV2Body, PipeStreamV2Descriptor } from "@seatd/protocol/pipe-stream-v2.types";
import type { PipeReader, ReadProgram } from "../adapters-v2/pipe-adapter.port.ts";
import { textReader } from "../adapters-v2/pipe-lines.policy.ts";
import type { OutputCut } from "../pipe/pipe-child-capture.adapter.ts";

interface ReadStream {
  publish(body: PipeStreamV2Body, options: { readonly child: number }): boolean;
  publishAdapterFacts(facts: readonly AdapterFact[], options: { readonly child: number }): boolean;
  /** Told when a workflow lacks a fact in its record. Any other program outlives that. */
  onUnhealthy?(reason: string): void;
}

/** One program as the adapter hears of it: each thing right after the journal has it. */
interface Reading {
  output(stream: PipeStreamV2Descriptor, bytes: Uint8Array): void;
  endOutput(stream: PipeStreamV2Descriptor, cut?: OutputCut): void;
  /** Both its outputs have ended by then. `at` is the time the journal has for it. */
  exited(at: number, code: number): void;
}

/**
 * Records what an adapter that only reads says of each program. It hears of the program what the journal has, and as
 * soon as the journal has it, so a replay of the recording finds the same facts in the same order. It writes nothing to
 * the program or its caller.
 */
class AdapterReader {
  readonly #reader: PipeReader;
  readonly #stream: ReadStream;
  /** The program that started last, once it has ended, and whether the outputs of all were read whole. */
  #last: { readonly program: ReadProgram; readonly generation: number } | undefined;
  #isComplete = true;

  constructor(reader: PipeReader, stream: ReadStream) {
    this.#reader = reader;
    this.#stream = stream;
  }

  observe(generation: number, start: { readonly pid: number; readonly at: number }): Reading {
    const program = this.#reader.open(generation);
    this.#record(program.started(String(start.pid), start.at), generation);
    const decoders = { stdout: textReader(), stderr: textReader() };
    /** How each output ended: whole, or cut, and then its last line may be half of one. */
    const ends = new Map<PipeStreamV2Descriptor, OutputCut | undefined>();
    const read = (stream: PipeStreamV2Descriptor, bytes?: Uint8Array): void => {
      if (stream === "stdout" || this.#reader.shouldReadStderr) {
        const chunk = decoders[stream].decode(bytes, { stream: bytes !== undefined });
        const isFinal = bytes === undefined;
        const { facts, unread } = program.receiveNow({ generation, stream, chunk, isFinal });
        this.#record(facts, generation);
        this.#lack(unread, generation, stream);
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
      exited: (at: number, code: number): void => {
        const isComplete = [...ends.values()].every((cut) => cut === undefined);
        this.#record(program.ended({ at, code, isComplete }), generation);
        // A program that ended before the next one started can still be told of after it, when its output was held.
        if (this.#last === undefined || this.#last.generation < generation) {
          this.#last = { program, generation };
        }
        this.#isComplete &&= isComplete;
      },
    };
  }

  /** The launch is over, with all its programs. */
  close(): void {
    if (this.#last === undefined) {
      return;
    }
    const { program, generation } = this.#last;
    const { facts, unread } = program.closed(this.#isComplete);
    this.#lack(unread, generation);
    this.#record(facts, generation);
  }

  /** Records what the adapter could not make sense of. */
  #lack(detail: string | undefined, child: number, stream?: PipeStreamV2Descriptor): void {
    if (detail !== undefined) {
      this.#stream.publish(
        { kind: "gap", reason: "unreadable", ...(stream !== undefined && { stream }), detail },
        { child },
      );
    }
  }

  #record(facts: readonly AdapterFact[], child: number): void {
    for (const fact of facts) {
      // One that is too large for the journal leaves a gap there.
      if (!this.#stream.publishAdapterFacts([fact], { child })) {
        this.#stream.onUnhealthy?.(`the fact ${fact.name} could not be recorded`);
      }
    }
  }
}

export { AdapterReader };
