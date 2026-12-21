import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import { adapterFactFromFrame } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { isTranslatorStreamEvent } from "@seatd/protocol/pipe-translators";
import type { TranslatorOutput, TranslatorStreamEvent } from "@seatd/protocol/pipe-translators.types";
import { Lines } from "../adapters-v2/pipe-lines.policy.ts";
import { writeStdoutWithBackpressure } from "../pipe/pipe-output-writer.adapter.ts";
import { readStreamWithDrain, runUntilDone } from "../pipe/pipe-stream-drain.service.ts";
import type { TranslatorSession } from "../translators-v2/pipe-translator.port.ts";
import type { PipeStreamV2Session } from "./pipe-stream-v2.service.ts";

function eventOf(frame: PipeStreamV2Frame, catalog: AdapterCatalog): TranslatorStreamEvent | undefined {
  const { child, seq, at, kind } = frame;
  const base = { child, seq, at };
  switch (kind) {
    case "catalog":
      return { ...base, kind, catalog };
    case "fact":
      return { ...base, kind, fact: adapterFactFromFrame(frame) };
    case "output":
      return { ...frame, isPartial: frame.partial === true };
    case "outcome": {
      const event = { ...base, kind, receipt: frame.payload };
      if (isTranslatorStreamEvent(event)) {
        return event;
      }
      return undefined;
    }
    case "gap":
      return { ...base, kind, reason: frame.reason };
    case "closed":
      return { ...base, kind, isComplete: frame.isSealed };
    default:
      return undefined;
  }
}

const encoder = new TextEncoder();
async function writeOutput(output: TranslatorOutput): Promise<void> {
  const bytes = [...output.frames.map((line) => encoder.encode(line)), ...(output.rawBytes ?? [])];
  if (bytes.length > 0) {
    await writeStdoutWithBackpressure(new Uint8Array(Bun.concatArrayBuffers(bytes)));
  }
}

class Translation {
  readonly session: TranslatorSession;
  readonly stream: PipeStreamV2Session;
  readonly failed: (error: unknown) => void;
  readonly lifetime = new AbortController();
  tail = Promise.resolve();
  pending: { last: number } | undefined;
  hasGap = false;
  constructor(session: TranslatorSession, stream: PipeStreamV2Session, failed: (error: unknown) => void) {
    this.session = session;
    this.stream = stream;
    this.failed = failed;
  }
  async send(output: TranslatorOutput): Promise<void> {
    for (const { pipeAction: action } of output.actions) {
      const { token, daemon } = this.stream.actions.destination();
      const request = { token, action };
      const submit = { control: daemon.pipeControl, ordinary: daemon.pipeInput }[action.class];
      const receipt = submit(request);
      if ("error" in receipt || receipt.reason === "id_conflict") {
        throw new Error("translated action was not admitted");
      }
    }
    if ((output.rawInput?.length ?? 0) > 0) {
      throw new Error("only native passthrough owns raw input");
    }
    await writeOutput(output);
  }
  enqueue(next: () => Promise<void>): void {
    // A client message is an ordering boundary between journal ranges.
    this.pending = undefined;
    this.tail = this.tail
      .then(async () => {
        if (!this.lifetime.signal.aborted) {
          await next();
        }
      })
      .catch((error: unknown) => {
        this.lifetime.abort(error);
        this.failed(error);
      });
  }
  forward(first: number, last: number, catalog: AdapterCatalog): Promise<void> {
    return runUntilDone(first, async (seq) => {
      if (seq > last) {
        return { kind: "done" };
      }
      const [frame] = this.stream.journal.range(seq, seq);
      if (frame === undefined) {
        throw new Error("missing committed translator event");
      }
      const event = eventOf(frame, catalog);
      if (event !== undefined) {
        this.hasGap ||= event.kind === "gap";
        if (event.kind === "closed" && this.hasGap) {
          await this.send(await this.session.onStream({ ...event, isComplete: false }));
        } else {
          await this.send(await this.session.onStream(event));
        }
      }
      return { kind: "continue", next: seq + 1 };
    });
  }
  // Retain a cursor, not a promise and a decoded event for every frame. While
  // the current range drains, all new events extend a single pending range.
  observe(seq: number, catalog: AdapterCatalog): void {
    if (this.lifetime.signal.aborted) {
      return;
    }
    if (this.pending !== undefined) {
      this.pending.last = seq;
      return;
    }
    const range = { last: seq };
    this.enqueue(() => {
      if (this.pending === range) {
        this.pending = undefined;
      }
      return this.forward(seq, range.last, catalog);
    });
    this.pending = range;
  }
  start(catalog: AdapterCatalog, initial: TranslatorOutput): void {
    this.enqueue(() => this.send(initial));
    this.stream.journal.subscribe(
      { kind: "after", cursorSeq: 0 },
      {
        onFrame: (frame: PipeStreamV2Frame): boolean => {
          this.observe(frame.seq, catalog);
          return true;
        },
      },
    );
  }
  async client(caller: AsyncIterable<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const lines = new Lines();
    const push = (text: string, isFinal: boolean): Promise<void> => {
      const batch = lines.push(text, isFinal);
      this.enqueue(() =>
        runUntilDone(0, async (index) => {
          const line = batch[index];
          if (line === undefined) {
            return { kind: "done" };
          }
          await this.send(await this.session.onClient(`${line}\n`));
          return { kind: "continue", next: index + 1 };
        }),
      );
      return this.tail;
    };
    await readStreamWithDrain(caller, {
      onChunk: (chunk: Uint8Array) => push(decoder.decode(chunk, { stream: true }), false),
    });
    await push(decoder.decode(), true);
  }
  async close(): Promise<void> {
    await this.tail;
    const failed = this.lifetime.signal.aborted;
    this.lifetime.abort();
    const output = await this.session.close();
    if (failed) {
      this.lifetime.signal.throwIfAborted();
    }
    await writeOutput(output);
  }
}

export { eventOf, Translation };
