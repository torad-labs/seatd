import { channelKey, openMessage, sealMessage } from "@seatd/host/private-channel";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { launcherContext } from "@seatd/protocol/launcher-proof";
import type { Cleanups } from "./_cleanups.ts";
import { objectOf } from "./_json-reading.ts";
import { createRawPayloads, frameObject } from "./_raw-frames.ts";

interface Receipt {
  result: JsonObject;
  frame: Uint8Array;
}
interface Controller {
  fd: number;
  next(): Promise<JsonObject>;
  request(verb: string, fields: JsonObject, options?: { generation: number }): Promise<Receipt>;
}
function controllers(
  cleanups: Cleanups,
): (socketPath: string, token: string, secret: string) => Promise<Controller> {
  return async (socketPath: string, token: string, secret: string): Promise<Controller> => {
    const incoming = createRawPayloads();
    const socket = await Bun.connect({
      unix: socketPath,
      socket: {
        data(_peer: Bun.Socket<undefined>, chunk: Uint8Array): void {
          incoming.accept(chunk);
        },
      },
    });
    cleanups.add(() => {
      socket.terminate();
    });
    socket.write(frameObject({ token, launcherKey: secret }));
    const hello = objectOf(await incoming.next()).result;
    if (
      !isJsonObjectValue(hello) ||
      typeof hello.launcherChallenge !== "string" ||
      !("fd" in socket) ||
      typeof socket.fd !== "number"
    ) {
      throw new Error("no launcher channel");
    }
    const challenge = hello.launcherChallenge;
    const key = await channelKey(secret);
    let serial = 0;
    return {
      fd: socket.fd,
      next: async (): Promise<JsonObject> => objectOf(await incoming.next()),
      async request(verb: string, fields: JsonObject, { generation } = { generation: 0 }): Promise<Receipt> {
        const args = { ...fields, launcherGeneration: generation };
        serial += 1;
        const context = launcherContext(challenge, { serial, verb, args });
        const proof = await sealMessage(key, { context, text: "" });
        const frame = frameObject({ verb, args: { ...args, launcherProof: { serial, proof } } });
        socket.write(frame);
        const reply = objectOf(await incoming.next());
        if (!isJsonObjectValue(reply.result) || typeof reply.result.launcherReply !== "string") {
          throw new Error(`launcher request refused: ${JSON.stringify(reply.reason)}`);
        }
        const text = await openMessage(key, {
          context: `reply:${context}`,
          sealed: reply.result.launcherReply,
        });
        if (text === undefined) {
          throw new Error("reply went to the wrong channel");
        }
        return { result: objectOf(text), frame };
      },
    };
  };
}

export { type Controller, controllers };
