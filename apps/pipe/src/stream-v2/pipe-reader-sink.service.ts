import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import { encodePipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import type { TranslatorOutput } from "@seatd/protocol/pipe-translators.types";
import { UnreadLines } from "../adapters-v2/unread-lines.service.ts";
import { writeStdoutWithBackpressure } from "../pipe/pipe-output-writer.adapter.ts";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import { runUntilDone } from "../pipe/pipe-stream-drain.service.ts";
import type { TranslatorSession } from "../translators-v2/pipe-translator.port.ts";
import { openTranslator } from "../translators-v2/pipe-translator.service.ts";
import { selectTranslator } from "../translators-v2/pipe-translator-profile.adapter.ts";
import { eventOf } from "./pipe-frame-event.policy.ts";
import { writeOutput } from "./pipe-translate.service.ts";

/* Where a reader's frames go: to stdout as they are, or through a translator that puts them in the reader's words. */

interface ReaderSink {
  write(frames: readonly PipeStreamV2Frame[]): Promise<void>;
  close(): Promise<void>;
}

function encodeFrames(frames: readonly PipeStreamV2Frame[]): Uint8Array {
  const lines: Uint8Array[] = [];
  for (const frame of frames) {
    const encoded = encodePipeStreamV2Frame(frame);
    if (encoded.ok) {
      lines.push(encoded.value);
    }
  }
  return new Uint8Array(Bun.concatArrayBuffers(lines));
}

const PLAIN_SINK: ReaderSink = {
  async write(frames: readonly PipeStreamV2Frame[]): Promise<void> {
    if (frames.length > 0) {
      await writeStdoutWithBackpressure(encodeFrames(frames));
    }
  },
  close: () => Promise.resolve(),
};

/** A reader only looks on, so nothing its translator would ask of the program is asked. */
class TranslatedSink implements ReaderSink {
  readonly session: TranslatorSession;
  readonly catalog: AdapterCatalog;
  readonly unread = new UnreadLines("events");
  readonly say: (message: string) => Promise<void>;
  generation = 1;
  constructor(
    session: TranslatorSession,
    options: { readonly catalog: AdapterCatalog; say(message: string): Promise<void> },
  ) {
    this.session = session;
    this.catalog = options.catalog;
    this.say = options.say;
  }
  async #translate(frame: PipeStreamV2Frame): Promise<void> {
    if (frame.kind === "fact" && frame.generation > this.generation) {
      this.generation = frame.generation;
      await writeOutput(await this.session.replace(frame.generation, this.catalog));
    }
    const event = eventOf(frame, this.catalog);
    if (event !== undefined) {
      await writeOutput(await this.session.onStream(event));
    }
  }
  /** One frame the translator cannot take costs that frame, unless the translator itself is gone. */
  async #take(frame: PipeStreamV2Frame): Promise<void> {
    try {
      await this.#translate(frame);
    } catch (error: unknown) {
      if (this.session.hasEnded) {
        throw error;
      }
      this.unread.note(describeError(error));
      const unread = this.unread.say();
      if (unread !== undefined) {
        await this.say(unread);
      }
    }
  }
  async write(frames: readonly PipeStreamV2Frame[]): Promise<void> {
    await runUntilDone(0, async (index) => {
      const frame = frames[index];
      if (frame === undefined) {
        return { kind: "done" };
      }
      await this.#take(frame);
      return { kind: "continue", next: index + 1 };
    });
  }
  async close(): Promise<void> {
    await writeOutput(await this.session.close());
  }
}

async function translatedSink(
  spec: unknown,
  options: {
    readonly source: string;
    readonly catalog: AdapterCatalog;
    say(message: string): Promise<void>;
  },
): Promise<ReaderSink> {
  const { source, catalog, say } = options;
  const translator = await selectTranslator(spec, undefined, catalog.adapter);
  let initial: TranslatorOutput;
  let session: TranslatorSession;
  try {
    const opened = await openTranslator(translator, {
      source,
      catalog,
      sessionId: source,
      actor: "reader",
      generation: 1,
    });
    if (!opened.ok) {
      throw new Error(opened.negotiation.reason);
    }
    ({ initial, session } = opened);
  } catch (error) {
    await translator.close();
    throw error;
  }
  await writeOutput(initial);
  return new TranslatedSink(session, { catalog, say });
}

export type { ReaderSink };
export { PLAIN_SINK, translatedSink };
