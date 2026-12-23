import type { AdapterCatalog, AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import type { PipeStreamV2Body, PipeStreamV2Descriptor } from "@seatd/protocol/pipe-stream-v2.types";
import type { PipeReader } from "../adapters-v2/pipe-adapter.port.ts";
import { textReader } from "../adapters-v2/pipe-lines.policy.ts";
import type { ChildSubscriber } from "../pipe/pipe-child-capture.adapter.ts";
import type { PipeJournal } from "./pipe-journal.port.ts";

interface ReadStream {
  readonly journal: PipeJournal;
  publish(body: PipeStreamV2Body, options: { readonly child: number }): boolean;
  publishAdapterFacts(facts: readonly AdapterFact[], options: { readonly child: number }): boolean;
  /** Told when a workflow lacks a fact in its record. Any other program outlives that. */
  onUnhealthy?(reason: string): void;
}

/**
 * Records what an adapter that only reads says of a program. It hears each output right after the journal has it, so a
 * replay of the recording makes the same facts, and nothing it does is between the program and its caller.
 */
class AdapterReader {
  readonly catalog: AdapterCatalog;
  readonly journal: PipeJournal;
  /** Nothing is sent to the program through it. */
  readonly dispatched = new Map<string, never>();
  readonly #reader: PipeReader;
  readonly #stream: ReadStream;
  generation = 0;

  constructor(reader: PipeReader, stream: ReadStream) {
    this.catalog = reader.catalog;
    this.journal = stream.journal;
    this.#reader = reader;
    this.#stream = stream;
  }

  /** Reads the program of a generation, in place of the one before. */
  observe(generation: number): ChildSubscriber {
    this.generation = generation;
    this.#reader.bindNow(generation);
    const decoders = { stdout: textReader(), stderr: textReader() };
    const unended = new Set(["stdout", "stderr"]);
    const read = (stream: PipeStreamV2Descriptor, bytes?: Uint8Array): void => {
      if (stream === "stdout" || this.#reader.shouldReadStderr) {
        const chunk = decoders[stream].decode(bytes, { stream: bytes !== undefined });
        this.#record(generation, stream, { chunk, isFinal: bytes === undefined });
      }
    };
    return {
      output: read,
      endOutput(stream: PipeStreamV2Descriptor): void {
        unended.delete(stream);
        if (unended.size === 0) {
          read("stderr");
          read("stdout");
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

  #record(
    generation: number,
    stream: PipeStreamV2Descriptor,
    output: { readonly chunk: string; readonly isFinal: boolean },
  ): void {
    const child = { child: generation };
    const { facts, unread } = this.#reader.receiveNow({ ...output, generation, stream });
    for (const fact of facts) {
      // One that is too large for the journal leaves a gap there.
      if (!this.#stream.publishAdapterFacts([fact], child)) {
        this.#stream.onUnhealthy?.(`the fact ${fact.name} could not be recorded`);
      }
    }
    if (unread !== undefined) {
      this.#stream.publish({ kind: "gap", reason: "unreadable", stream, detail: unread }, child);
    }
  }
}

export { AdapterReader };
