import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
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
import { eventOf } from "./pipe-frame-event.policy.ts";
import { type FrameRange, framesOf } from "./pipe-frame-range.service.ts";
import type { PipeStreamV2Session } from "./pipe-stream-v2.service.ts";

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

/** The part of a session that a translator speaks for. */
interface TranslatedStream {
  readonly journal: PipeStreamV2Session["journal"];
  readonly actions: Pick<PipeStreamV2Session["actions"], "destination">;
}

class Translation {
  readonly session: TranslatorSession;
  readonly stream: TranslatedStream;
  readonly options: TranslationOptions;
  readonly lifetime = new AbortController();
  /** Whether the translator ended before all was said through it. */
  hasFailed = false;
  readonly unread = new UnreadLines("events");
  tail = Promise.resolve();
  pending: FrameRange | undefined;
  hasGap = false;
  /** The sequence after the last frame that was read. */
  next = 1;
  constructor(session: TranslatorSession, stream: TranslatedStream, options: TranslationOptions) {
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
  /** Says what the journal no longer had when its turn came, unless the frame after it is the one that says so. */
  async #missed({ seq, at, child, kind }: PipeStreamV2Frame): Promise<void> {
    const from = this.next;
    this.next = seq + 1;
    if (seq <= from || kind === "gap") {
      return;
    }
    this.hasGap = true;
    await this.translate({
      child,
      seq: seq - 1,
      at,
      kind: "gap",
      reason: "dropped",
      detail: `the journal no longer keeps ${from} to ${seq - 1}`,
    });
  }
  forward(range: FrameRange, catalog: AdapterCatalog): Promise<void> {
    const frames = framesOf(this.stream.journal, range);
    return runUntilDone(frames.next(), async (read) => {
      if (read.done === true) {
        return { kind: "done" };
      }
      await this.#missed(read.value);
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
  observe(frame: PipeStreamV2Frame, catalog: AdapterCatalog): void {
    if (this.lifetime.signal.aborted) {
      return;
    }
    const { seq } = frame;
    let range = this.pending;
    if (range === undefined) {
      const begun: FrameRange = { first: seq, last: seq, unsaved: [] };
      this.enqueue(() => {
        if (this.pending === begun) {
          this.pending = undefined;
        }
        return this.forward(begun, catalog);
      });
      this.pending = begun;
      range = begun;
    }
    range.last = seq;
    if (this.stream.journal.health().kind !== "active") {
      range.unsaved.push(frame);
    }
  }
  start(catalog: AdapterCatalog, initial: TranslatorOutput): void {
    this.enqueue(() => this.send(initial));
    this.stream.journal.subscribe(
      { kind: "after", cursorSeq: 0 },
      {
        onFrame: (frame: PipeStreamV2Frame): boolean => {
          this.observe(frame, catalog);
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

export { Translation, writeOutput };
