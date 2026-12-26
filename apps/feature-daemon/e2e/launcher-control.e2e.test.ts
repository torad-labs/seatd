import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { channelKey, openMessage, privateKeyText, sealMessage } from "@seatd/host/private-channel";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { launcherContext } from "@seatd/protocol/launcher-proof";
import { createCleanups } from "./_cleanups.ts";
import { objectOf } from "./_json-reading.ts";
import { memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";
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
  request(verb: string, fields: JsonObject, options?: { generation: number }): Promise<Receipt>;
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
}

const alias = "renamed";
const seat = "shared-control";
test("a wrapped program holding the authenticated descriptor and seat token cannot speak for its launcher", async () => {
  const daemon = await cleanups.startDaemon();
  const secret = privateKeyText();
  const owner = await controller(daemon.root.config.socketPath, daemon.hostToken, secret);
  const launch = { seat, provider: "/bin/cat", workDir: daemon.home.dir, extraArgs: [] };
  const {
    result: { token, scope },
  } = await owner.request("pipeSpawn", launch);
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
    adopt: { pid, token, ...(scope !== undefined && { scope }) },
  };

  expect(
    (
      await daemon.host.call("seatRename", {
        args: { seat, to: alias },
        read: () => ({ ok: true, value: true }),
      })
    ).ok,
  ).toBe(true);
  const attempts = [
    frameObject({ verb: "pipeInput", args: { seat: alias, token } }),
    frameObject({ verb: "pipeReport", args: { seat: alias, token, event: "exited", code: 0 } }),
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
  const rejoined = await controller(daemon.root.config.socketPath, daemon.hostToken, secret);
  expect((await rejoined.request("pipeSpawn", adoption)).result.token).toBe(token);
  await replaceChild(owner, rejoined, token);
});

async function replaceChild(owner: Controller, rejoined: Controller, token: string): Promise<void> {
  const next = Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "ignore" });
  cleanups.add(async () => {
    await next.stdin.end();
    await next.exited;
  });
  await rejoined.request("pipeReport", { seat, token, event: "replacing", replacement: 1 });
  await rejoined.request(
    "pipeReport",
    { seat, token, event: "replaced", replacement: 1, pid: next.pid },
    { generation: 1 },
  );
  // The other connection still has the last generation when the replacement acknowledgement is lost.
  await expect(owner.request("pipeInput", { seat, token })).rejects.toThrow("launcher generation changed");
  await rejoined.request("pipeReport", { seat, token, event: "exited", code: 0 }, { generation: 1 });
}

test("a new legacy launch can report after a protected plan of the same name failed", async () => {
  const daemon = await cleanups.startDaemon();
  const legacyName = "reusable";
  const owner = await controller(daemon.root.config.socketPath, daemon.hostToken, privateKeyText());
  const args = { seat: legacyName, provider: "/bin/cat", workDir: daemon.home.dir, extraArgs: [] };
  const { result } = await owner.request("pipeSpawn", args);
  await owner.request("pipeReport", {
    seat: legacyName,
    token: result.token ?? "",
    event: "failed",
    reason: "program unavailable",
  });
  const plan = await daemon.host.call("pipeSpawn", {
    args,
    read: (value: JsonObject[keyof JsonObject]) => ({ ok: true, value }),
  });
  if (!(plan.ok && isJsonObjectValue(plan.value))) {
    throw new Error("second launch refused");
  }
  const reported = await daemon.host.call("pipeReport", {
    args: { seat: legacyName, token: plan.value.token ?? "", event: "failed", reason: "program unavailable" },
    read: () => ({ ok: true, value: true }),
  });
  expect(reported.ok).toBe(true);
});

test("a nested launch rejoins from SQLite with its own proof, not the parent's credential", async () => {
  const rig = memoryHolderRig(cleanups);
  const home = await rig.freshHome();
  const holder = memoryHolder();
  const first = await rig.bootOver(home, holder);
  const parent = await controller(first.root.config.socketPath, first.hostToken, privateKeyText());
  const args = { seat: "outer", provider: "/bin/cat", workDir: home.dir, extraArgs: [] };
  const outer = (await parent.request("pipeSpawn", args)).result;
  const leader = Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "ignore" });
  const worker = Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "ignore" });
  cleanups.add(async () => {
    await leader.stdin.end();
    await worker.stdin.end();
    await Promise.all([leader.exited, worker.exited]);
  });
  if (typeof outer.token !== "string") {
    throw new Error("missing parent credential");
  }
  const started = { event: "started", seat: args.seat, token: outer.token, pid: leader.pid };
  await parent.request("pipeReport", started);
  const secret = privateKeyText();
  const inner = await controller(first.root.config.socketPath, outer.token, secret);
  const nested = { ...args, seat: "nested" };
  const plan = (await inner.request("pipeSpawn", nested)).result;
  if (typeof plan.token !== "string") {
    throw new Error("missing nested credential");
  }
  await inner.request("pipeReport", { ...started, seat: nested.seat, pid: worker.pid, token: plan.token });
  await first.stop();
  const second = await rig.bootOver(home, holder);
  const adoption = { ...nested, adopt: { token: plan.token, pid: worker.pid } };
  const wrong = await controller(second.root.config.socketPath, second.hostToken, privateKeyText());
  await expect(wrong.request("pipeSpawn", adoption)).rejects.toThrow("launcher not verified");
  const restored = await controller(second.root.config.socketPath, second.hostToken, secret);
  expect((await restored.request("pipeSpawn", adoption)).result.token).toBe(plan.token);
  await restored.request("pipeReport", { seat: nested.seat, token: plan.token, event: "exited", code: 0 });
});
