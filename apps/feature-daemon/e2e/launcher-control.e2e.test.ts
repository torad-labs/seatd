import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { channelKey, openMessage, privateKeyText, sealMessage } from "@seatd/host/private-channel";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { launcherContext } from "@seatd/protocol/launcher-proof";
import { createCleanups } from "./_cleanups.ts";
import { objectOf } from "./_json-reading.ts";
import { createRawPayloads, frameObject } from "./_raw-frames.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);

interface Receipt {
  result: JsonObject;
  frame: Uint8Array;
}
interface Controller {
  fd: number;
  next(): Promise<JsonObject>;
  request(verb: string, fields: JsonObject): Promise<Receipt>;
}
async function controller(socketPath: string, token: string, secret: string): Promise<Controller> {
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
    async request(verb: string, fields: JsonObject, generation = 0): Promise<Receipt> {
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
}

test("a wrapped program holding the authenticated descriptor and seat token cannot speak for its launcher", async () => {
  const daemon = await cleanups.startDaemon();
  const seat = "shared-control";
  const secret = privateKeyText();
  const path = daemon.root.config.socketPath;
  const owner = await controller(path, daemon.hostToken, secret);
  const launch = { seat, provider: "/bin/cat", workDir: daemon.home.dir, extraArgs: [] };
  const plan = (await owner.request("pipeSpawn", launch)).result;
  const { token } = plan;
  if (typeof token !== "string") {
    throw new Error("missing plan token");
  }
  // cat's stdout is a duplicate of the authenticated socket, not a second connection.
  const child = Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: owner.fd });
  cleanups.add(async () => {
    await child.stdin.end();
    await child.exited;
  });
  const { pid } = child;
  const start = await owner.request("pipeReport", { seat, token, pid, event: "started" });
  const adoption = {
    ...launch,
    adopt: { pid, token, ...(plan.scope !== undefined && { scope: plan.scope }) },
  };
  const attempts = [
    start.frame,
    frameObject({ verb: "pipeSpawn", args: adoption }),
    frameObject({ verb: "pipeReport", args: { seat, token, event: "exited", code: 0 } }),
    frameObject({ verb: "pipeInput", args: { seat, token } }),
    frameObject({
      verb: "fleetMeter",
      args: { seat, token, pid, questions: 0, isMetered: true, isTurnOpen: false, results: 0 },
    }),
  ];
  for (const frame of attempts) {
    child.stdin.write(frame);
    await child.stdin.flush();
    expect(await owner.next()).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
  }
  const other = await daemon.connect(token);
  cleanups.add(() => other.close());
  expect(
    await other.call("pipeSpawn", { args: adoption, read: () => ({ ok: true, value: true }) }),
  ).toMatchObject({ ok: false });
  const rejoined = await controller(path, daemon.hostToken, secret);
  expect((await rejoined.request("pipeSpawn", adoption)).result.token).toBe(token);
  await rejoined.request("pipeReport", { seat, token, event: "exited", code: 0 });
});
