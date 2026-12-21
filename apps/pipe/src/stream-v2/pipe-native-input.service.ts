import { MAX_FRAME_BYTES } from "@seatd/protocol/limits";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { recordOf } from "../adapters-v2/pipe-lines.policy.ts";
import { readStreamWithDrain, runUntilDone } from "../pipe/pipe-stream-drain.service.ts";
import { desktopTextOf } from "../translators-v2/desktop-translator.policy.ts";
import type { LiveDriver } from "./pipe-live-driver.service.ts";

// Native JSON already contains the client's UUID. Admit it without regenerating
// its wire representation, including optional blocks, whitespace and CRLF.
async function pass(line: string, driver: LiveDriver): Promise<void> {
  const frame = recordOf(line);
  if (frame?.type === "user" && isName(frame.uuid) && isObject(frame.message)) {
    const { owner: sender, source, token, daemon } = driver.actions.destination();
    const id = frame.uuid;
    const action = {
      sender,
      source,
      id,
      kind: "input",
      class: "ordinary",
      expectedGeneration: driver.generation,
      payload: { text: desktopTextOf(frame.message.content), wire: line },
    };
    const receipt = daemon.pipeInput({ token, action });
    if ("error" in receipt || receipt.outcome === "refused") {
      throw new Error("native input admission refused");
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

async function nativeInput(source: AsyncIterable<Uint8Array>, driver: LiveDriver): Promise<void> {
  if (driver.adapter.catalog.adapter !== "claude-stream") {
    throw new Error("protocol passthrough requires a native Claude stream or a raw launch");
  }
  const decoder = new TextDecoder("utf-8", { fatal: true, ...Object.fromEntries([["ignoreBOM", true]]) });
  let tail = "";
  await readStreamWithDrain(source, {
    onChunk(bytes: Uint8Array): Promise<void> {
      const lines = (tail + decoder.decode(bytes, { stream: true })).split("\n");
      tail = lines.pop() ?? "";
      if (tail.length > MAX_FRAME_BYTES) {
        throw new Error("oversized native input");
      }
      return runUntilDone(0, async (index) => {
        const line = lines[index];
        if (line === undefined) {
          return { kind: "done" };
        }
        await pass(`${line}\n`, driver);
        return { kind: "continue", next: index + 1 };
      });
    },
  });
  tail += decoder.decode();
  if (tail.length > 0) {
    await pass(tail, driver);
  }
  await driver.endClientInput();
}

export { nativeInput };
