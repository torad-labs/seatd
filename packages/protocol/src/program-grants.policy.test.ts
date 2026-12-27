import { expect, test } from "bun:test";
import { buildVerbFrame } from "./frame-builders.ts";
import { encodeFrame, FrameDecoder } from "./frame-codec.ts";
import { guardFrame } from "./frame-guard.ts";
import type { JsonObject } from "./json-value.types.ts";
import { parseManagedRequest } from "./managed-pipes.ts";

/** Only the socket is in memory; the client and receiver exchange protocol 1 frames. */
function listen(port: MessagePort): Promise<ReturnType<typeof parseManagedRequest>> {
  return new Promise((resolve, reject) => {
    port.onmessage = ({ data: bytes }: Parameters<NonNullable<MessagePort["onmessage"]>>[0]): void => {
      if (!(bytes instanceof Uint8Array)) {
        reject(new Error("Expected a byte frame"));
        return;
      }
      const [frame] = new FrameDecoder().push(bytes).frames;
      if (frame?.kind !== "payload") {
        reject(new Error("Invalid launch frame"));
        return;
      }
      const guarded = guardFrame(frame.payload, (verb) => verb === "managedPipe");
      if (!guarded.ok || guarded.value.kind !== "verb") {
        reject(new Error("Not a managed request"));
        return;
      }
      resolve(parseManagedRequest(guarded.value.args));
    };
  });
}

async function request(args: JsonObject): Promise<ReturnType<typeof parseManagedRequest>> {
  const frame = encodeFrame(buildVerbFrame("managedPipe", args));
  if (!frame.ok) {
    throw new Error("Launch frame too large");
  }
  const { port1, port2 } = new MessageChannel();
  try {
    const received = listen(port2);
    port1.postMessage(frame.value);
    return await received;
  } finally {
    port1.close();
    port2.close();
  }
}

test("a managed launch can delegate only explicit scoped grants", async () => {
  const launch = {
    op: "launch",
    launchKey: "build",
    session: "build",
    seat: "worker",
    scoped: true,
    template: { id: "tool", cwd: "/tmp", workspace: "isolated", argv: ["cat"], adapter: "stdio" },
  };
  const grant = { target: "reports", mode: "observe" };
  const realmPolicy = { grants: [grant] };
  expect(await request({ ...launch, realmPolicy })).toMatchObject({
    ok: true,
    value: { scoped: true, realmPolicy },
  });
  const { scoped: _scoped, ...unscoped } = launch;
  expect((await request({ ...unscoped, realmPolicy })).ok).toBe(false);
  for (const invalid of [
    { mode: "host" },
    { target: "*" },
    { target: "host" },
    { target: "seat:reports" },
    { target: "../reports" },
    { target: "." },
    { partition: "unbound" },
    { relation: "owned-child" },
    { mode: "partitioned" },
    { admin: true },
  ]) {
    expect(
      (
        await request({
          ...launch,
          realmPolicy: { grants: [{ ...grant, ...invalid }] },
        })
      ).ok,
    ).toBe(false);
  }
});
