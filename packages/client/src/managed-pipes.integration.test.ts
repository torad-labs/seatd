import { expect, test } from "bun:test";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { connectTo, HELLO, startRecordingDaemon } from "./_fake-daemon.ts";
import { managed } from "./seatd-client.ts";

test("an unadvertised managed verb never falls back to starting a seat", async () => {
  const { daemon, seen } = startRecordingDaemon([], HELLO);
  const client = await connectTo(daemon);
  try {
    expect((await managed(client, { op: "inspect", launchKey: "launch" })).ok).toBe(false);
    expect(seen).toEqual([]);
  } finally {
    client.close();
    daemon.stop();
  }
});

test("the action call preserves payload and fences, rejecting a reply of the wrong operation", async () => {
  const hello = {
    ok: true,
    result: {
      authenticated: true,
      protocolVersion: 1,
      capabilities: [MANAGED_CAPABILITY.action],
      writeEnc: ["latin1", "base64"],
    },
  };
  const key = { sender: "writer", id: "action" };
  const receipt = { ...key, outcome: "accepted", seq: 1, generation: 1 } as const;
  const { daemon, seen } = startRecordingDaemon(
    [
      { ok: true, result: { receipt } },
      { ok: true, result: { seat: "writer", episode: "seat_1" } },
    ],
    hello,
  );
  const client = await connectTo(daemon);
  const args = {
    op: "action",
    launchKey: "launch",
    episode: "seat_1",
    task: { id: "write", attempt: 1 },
    action: {
      ...key,
      source: "source",
      workId: "write:1",
      expectedChild: 1,
      expectedGeneration: 1,
      kind: "input",
      class: "ordinary",
      payload: { text: "   Hello  \n  " },
    },
  } as const;
  try {
    expect(await managed(client, args)).toEqual({ ok: true, value: { receipt } });
    expect(seen).toEqual([{ verb: "managedPipe", args }]);
    expect((await managed(client, { op: "lookup", launchKey: "launch", id: key.id })).ok).toBe(false);
  } finally {
    client.close();
    daemon.stop();
  }
});
