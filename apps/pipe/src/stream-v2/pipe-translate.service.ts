import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { adapterFactFromFrame } from "@seatd/protocol/pipe-stream-v2-facts";
import { isTranslatorStreamEvent } from "@seatd/protocol/pipe-translators";
import type {
  TranslatorAction,
  TranslatorOutput,
  TranslatorStreamEvent,
} from "@seatd/protocol/pipe-translators.types";
import { Lines, textReader } from "../adapters-v2/pipe-lines.policy.ts";
import { UnreadLines } from "../adapters-v2/unread-lines.service.ts";
import { writeStdoutWithBackpressure } from "../pipe/pipe-output-writer.adapter.ts";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import { readStreamWithDrain, runUntilDone } from "../pipe/pipe-stream-drain.service.ts";
import type { ClientRefusal, TranslatorSession } from "../translators-v2/pipe-translator.port.ts";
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
    case "process":
    case "action": {
      const { v: _version, source: _source, ...event } = frame;
      return event;
    }
    case "gap":
      return {
        ...base,
        kind,
        reason: frame.reason,
        ...(frame.detail !== undefined && { detail: frame.detail }),
      };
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

interface TranslationOptions {
  err(line: string): void;
  /** The translator is gone. What it was to say, nobody says any more. */
  stopped(error: unknown): void;
}

class Translation {
  readonly session: TranslatorSession;
  readonly stream: PipeStreamV2Session;
  readonly options: TranslationOptions;
  readonly lifetime = new AbortController();
  /** Whether the translator ended before all was said through it. */
  hasFailed = false;
  readonly unread = new UnreadLines("events");
  tail = Promise.resolve();
  pending: { last: number } | undefined;
  hasGap = false;
  constructor(session: TranslatorSession, stream: PipeStreamV2Session, options: TranslationOptions) {
    this.session = session;
    this.stream = stream;
    this.options = options;
  }
  /** Tells the client, through the translator when it has a way to, that something it sent did nothing. */
  async refuse(refusal: ClientRefusal): Promise<void> {
    const output = this.session.onRefused(refusal);
    if (output === undefined) {
      this.options.err(`seatd-pipe: ${refusal.name ?? "a message"} was not taken: ${refusal.reason}`);
      return;
    }
    await writeOutput(output);
  }
  async submit({ id, name, pipeAction: action }: TranslatorAction): Promise<void> {
    const { token, daemon } = this.stream.actions.destination();
    const request = { token, action };
    const submit = { control: daemon.pipeControl, ordinary: daemon.pipeInput }[action.class];
    const receipt = submit(request);
    if ("error" in receipt) {
      await this.refuse({ id, name, reason: `the action is ${receipt.error}` });
    } else if (receipt.reason === "id_conflict") {
      await this.refuse({ id, name, reason: "this id was used for another action" });
    }
  }
  async send(output: TranslatorOutput): Promise<void> {
    await runUntilDone(0, async (index) => {
      const action = output.actions[index];
      if (action === undefined) {
        return { kind: "done" };
      }
      await this.submit(action);
      return { kind: "continue", next: index + 1 };
    });
    if ((output.rawInput?.length ?? 0) > 0) {
      await this.refuse({ reason: "only native passthrough owns raw input" });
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
        this.hasFailed = true;
        this.lifetime.abort();
        this.options.stopped(error);
      });
  }
  /** One event the translator cannot take costs that event, unless the translator itself is gone. */
  async translate(event: TranslatorStreamEvent): Promise<void> {
    let output: TranslatorOutput;
    try {
      output = await this.session.onStream(event);
    } catch (error: unknown) {
      if (this.session.hasEnded) {
        throw error;
      }
      this.unread.note(describeError(error));
      const unread = this.unread.say();
      if (unread !== undefined) {
        this.options.err(`seatd-pipe: ${unread}`);
      }
      return;
    }
    await this.send(output);
  }
  forward(first: number, last: number, catalog: AdapterCatalog): Promise<void> {
    const frames = this.stream.journal.from(first)[Symbol.iterator]();
    return runUntilDone(frames.next(), async (read) => {
      if (read.done === true || read.value.seq > last) {
        frames.return?.();
        return { kind: "done" };
      }
      const event = eventOf(read.value, catalog);
      if (event !== undefined) {
        this.hasGap ||= event.kind === "gap";
        if (event.kind === "closed" && this.hasGap) {
          await this.translate({ ...event, isComplete: false });
        } else {
          await this.translate(event);
        }
      }
      return { kind: "continue", next: frames.next() };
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
  /** One message that cannot be read costs that message, unless the translator itself is gone. */
  async receive(line: string): Promise<void> {
    let output: TranslatorOutput;
    try {
      output = await this.session.onClient(line);
    } catch (error: unknown) {
      if (this.session.hasEnded) {
        throw error;
      }
      await this.refuse({ reason: describeError(error) });
      return;
    }
    await this.send(output);
  }
  async client(caller: AsyncIterable<Uint8Array>): Promise<void> {
    const decoder = textReader();
    const lines = new Lines();
    const push = (text: string, isFinal: boolean): Promise<void> => {
      const batch = lines.push(text, isFinal);
      this.enqueue(() =>
        runUntilDone(0, async (index) => {
          const line = batch[index];
          if (line === undefined) {
            return { kind: "done" };
          }
          await this.receive(`${line}\n`);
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
    this.lifetime.abort();
    try {
      await writeOutput(await this.session.close());
    } catch (error: unknown) {
      this.hasFailed = true;
      this.options.err(`seatd-pipe: ${describeError(error)}`);
    }
  }
}

export { eventOf, Translation, writeOutput };
