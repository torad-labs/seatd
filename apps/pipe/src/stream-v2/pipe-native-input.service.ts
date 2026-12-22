import type { JsonObject } from "@seatd/protocol/json-value.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { readsClaudeStream } from "../adapters-v2/bridged-program.policy.ts";
import { recordOf } from "../adapters-v2/pipe-lines.policy.ts";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import { readStreamWithDrain, runUntilDone } from "../pipe/pipe-stream-drain.service.ts";
import { desktopTextOf } from "../translators-v2/desktop-translator.policy.ts";
import type { LiveDriver } from "./pipe-live-driver.service.ts";

/** What an action keeps of a message. The most an action may hold is several times this. */
const MAX_RECORDED_CHARS = 32_768;

// Native JSON already contains the client's UUID. Admit it without regenerating
// its wire representation, including optional blocks, whitespace and CRLF.
async function pass(line: string, driver: LiveDriver): Promise<void> {
  const frame = recordOf(line);
  if (frame?.type === "user" && isName(frame.uuid) && isObject(frame.message)) {
    const { owner: sender, source, token, daemon } = driver.actions.destination();
    const id = frame.uuid;
    const text = desktopTextOf(frame.message.content);
    // The line itself is what goes in. A picture in it is too large for the record of the action, which has the words.
    let payload: JsonObject = { text, wire: line };
    if (line.length > MAX_RECORDED_CHARS) {
      payload = { text: text.slice(0, MAX_RECORDED_CHARS), isClipped: true };
    }
    const action = {
      sender,
      source,
      id,
      kind: "input",
      class: "ordinary",
      expectedGeneration: driver.generation,
      payload,
    };
    const receipt = daemon.pipeInput({ token, action });
    if ("error" in receipt) {
      throw new Error(`the message was not taken: ${receipt.error}`);
    }
    if (receipt.outcome === "refused") {
      throw new Error(`the message was not taken: ${receipt.detail ?? receipt.reason ?? "refused"}`);
    }
    if (receipt.outcome === "accepted") {
      driver.nativeLines.set(id, line);
    }
    await driver.tail;
    return;
  }
  await driver.run(async () => {
    await driver.input.write(driver.encoder.encode(line));
  });
}

async function nativeInput(
  source: AsyncIterable<Uint8Array>,
  driver: LiveDriver,
  err: (line: string) => void,
): Promise<void> {
  /** One message that is not taken costs that message, and the caller is told. */
  const offer = async (line: string): Promise<void> => {
    try {
      await pass(line, driver);
    } catch (error: unknown) {
      err(`seatd-pipe: ${describeError(error)}`);
    }
  };
  if (!readsClaudeStream(driver.adapter.catalog.adapter)) {
    throw new Error("protocol passthrough requires a native Claude stream or a raw launch");
  }
  const decoder = new TextDecoder("utf-8", Object.fromEntries([["ignoreBOM", true]]));
  let tail = "";
  await readStreamWithDrain(source, {
    onChunk(bytes: Uint8Array): Promise<void> {
      const lines = (tail + decoder.decode(bytes, { stream: true })).split("\n");
      tail = lines.pop() ?? "";
      return runUntilDone(0, async (index) => {
        const line = lines[index];
        if (line === undefined) {
          return { kind: "done" };
        }
        await offer(`${line}\n`);
        return { kind: "continue", next: index + 1 };
      });
    },
  });
  tail += decoder.decode();
  if (tail.length > 0) {
    await offer(tail);
  }
  await driver.endClientInput();
}

export { nativeInput };
