import type { JsonObject } from "@seatd/protocol/json-value.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { readsClaudeStream } from "../adapters-v2/bridged-program.policy.ts";
import { recordOf } from "../adapters-v2/pipe-lines.policy.ts";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import { readStreamWithDrain, runUntilDone } from "../pipe/pipe-stream-drain.service.ts";
import { desktopTextOf } from "../translators-v2/desktop-translator.policy.ts";
import { ByteLines, type Piece } from "./pipe-byte-lines.service.ts";
import type { LiveDriver } from "./pipe-live-driver.service.ts";
import type { OpenLine } from "./pipe-program-writer.service.ts";

/*
 * A client that speaks the program's own protocol. All it writes goes in, as the bytes it wrote and in that order, as
 * if nobody were between them: what cannot be recorded or adapted goes in without that. It is read no faster than the
 * program reads.
 */

/** What an action keeps of a message. The most an action may hold is several times this. */
const MAX_RECORDED_CHARS = 32_768;
const DECODER = new TextDecoder("utf-8", Object.fromEntries([["ignoreBOM", true]]));

interface Message {
  readonly id: string;
  readonly payload: JsonObject;
}

/** The message in a line, which already has the client's id for it. */
function messageOf(bytes: Uint8Array): Message | undefined {
  const line = DECODER.decode(bytes);
  const frame = recordOf(line);
  if (frame?.type !== "user" || !isName(frame.uuid) || !isObject(frame.message)) {
    return undefined;
  }
  const text = desktopTextOf(frame.message.content);
  if (line.length > MAX_RECORDED_CHARS) {
    // A picture is too large for the record of the action, which has the words.
    return { id: frame.uuid, payload: { text: text.slice(0, MAX_RECORDED_CHARS), isClipped: true } };
  }
  return { id: frame.uuid, payload: { text, wire: line } };
}

/** Why a message is not on record as an action, or nothing once it is, and then it goes in as that action. */
function unrecorded({ id, payload }: Message, driver: LiveDriver): string | undefined {
  try {
    const { owner: sender, source, token, daemon } = driver.actions.destination();
    const receipt = daemon.pipeInput({
      token,
      action: {
        sender,
        source,
        id,
        kind: "input",
        class: "ordinary",
        expectedGeneration: driver.generation,
        payload,
      },
    });
    if ("error" in receipt) {
      return receipt.error;
    }
    if (receipt.outcome === "accepted" && !driver.lane.native.has(id)) {
      return undefined;
    }
    return receipt.detail ?? receipt.reason ?? "its id was used before";
  } catch (error: unknown) {
    return describeError(error);
  }
}

class NativeClient {
  readonly driver: LiveDriver;
  readonly err: (line: string) => void;
  long: OpenLine | undefined;
  constructor(driver: LiveDriver, err: (line: string) => void) {
    this.driver = driver;
    this.err = err;
  }

  async #part({ bytes, isEnd }: Piece): Promise<void> {
    this.long ??= this.driver.writer.openLine();
    try {
      await this.long.write(bytes);
    } finally {
      if (isEnd) {
        this.long.end();
        this.long = undefined;
      }
    }
  }

  async #line(bytes: Uint8Array): Promise<void> {
    const { driver } = this;
    const message = messageOf(bytes);
    if (message !== undefined && driver.stopped === undefined) {
      const reason = unrecorded(message, driver);
      if (reason === undefined) {
        driver.lane.native.set(message.id, bytes);
        await driver.tail;
        await driver.writer.flushed;
        return;
      }
      this.err(`seatd-pipe: a message went in without a record of it: ${reason}`);
    }
    await driver.writer.write(bytes);
  }

  /** A program that has closed its input takes nothing more, which is said once. */
  async give(piece: Piece): Promise<void> {
    const { driver } = this;
    if (driver.writer.isBroken) {
      return;
    }
    try {
      if (piece.isPart) {
        await this.#part(piece);
      } else {
        await this.#line(piece.bytes);
      }
    } catch (error: unknown) {
      driver.unwritten(error);
    }
  }
}

async function nativeInput(
  source: AsyncIterable<Uint8Array>,
  driver: LiveDriver,
  err: (line: string) => void,
): Promise<void> {
  if (!readsClaudeStream(driver.adapter.catalog.adapter)) {
    throw new Error("protocol passthrough requires a native Claude stream or a raw launch");
  }
  driver.lane.isNative = true;
  const lines = new ByteLines();
  const client = new NativeClient(driver, err);
  const give = (pieces: readonly Piece[]): Promise<void> =>
    runUntilDone(0, async (index) => {
      const piece = pieces[index];
      if (piece === undefined) {
        return { kind: "done" };
      }
      await client.give(piece);
      return { kind: "continue", next: index + 1 };
    });
  await readStreamWithDrain(source, { onChunk: (chunk: Uint8Array) => give(lines.push(chunk)) });
  await give(lines.rest());
  await driver.endClientInput();
}

export { nativeInput };
