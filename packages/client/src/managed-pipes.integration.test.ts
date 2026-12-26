import { expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import {
  MANAGED_CAPABILITY,
  MANAGED_LAUNCH_GROUP_CAPABILITY,
  MANAGED_LAUNCH_RESTORE_CAPABILITY,
  MANAGED_LAUNCH_SCOPED_CAPABILITY,
} from "@seatd/protocol/managed-pipes";
import { SEAT_GROUPS_CAPABILITY } from "@seatd/protocol/seat-placement";
import { connectTo, HELLO, startRecordingDaemon } from "./_fake-daemon.ts";
import { managed } from "./seatd-client.ts";

test("an unadvertised managed verb never falls back to starting a seat", async () => {
  const { daemon, seen } = startRecordingDaemon([], HELLO);
  const client = await connectTo(daemon);
  try {
    expect((await managed(client, { op: "inspect", launchKey: "launch" })).ok).toBe(false);
    expect((await managed(client, { op: "peerAuthority", pid: 1, start: "1" })).ok).toBe(false);
    expect(seen).toEqual([]);
  } finally {
    client.close();
    daemon.stop();
  }
});

function helloWith(...capabilities: readonly string[]): JsonValue {
  const result = { authenticated: true, protocolVersion: 1, capabilities, writeEnc: ["latin1", "base64"] };
  return { ok: true, result };
}

test("a launch that names a group is sent only to a daemon that reads one there", async () => {
  const template = {
    id: "cat",
    workspace: "shared",
    cwd: "/tmp",
    argv: ["/bin/cat"],
    adapter: "raw",
  } as const;
  const args = {
    op: "launch",
    launchKey: "key",
    session: "run",
    seat: "writer",
    group: "batch",
    template,
  } as const;
  const { launch } = MANAGED_CAPABILITY;
  const older = startRecordingDaemon([], helloWith(launch, SEAT_GROUPS_CAPABILITY));
  const olderClient = await connectTo(older.daemon);
  const receipt = {
    launchKey: "key",
    session: "run",
    seat: "writer",
    group: "batch",
    declaration: "cat",
    cwd: "/tmp",
    directory: "/tmp/journal",
    status: "registered",
  };
  const current = startRecordingDaemon(
    [{ ok: true, result: receipt }],
    helloWith(launch, MANAGED_LAUNCH_GROUP_CAPABILITY),
  );
  const client = await connectTo(current.daemon);
  try {
    expect(await managed(olderClient, args)).toMatchObject({
      ok: false,
      error: { kind: "refused", reason: `daemon does not advertise ${MANAGED_LAUNCH_GROUP_CAPABILITY}` },
    });
    expect(older.seen).toEqual([]);
    expect(await managed(client, args)).toMatchObject({ ok: true, value: receipt });
    expect(current.seen).toEqual([{ verb: "managedPipe", args }]);
  } finally {
    olderClient.close();
    client.close();
    older.daemon.stop();
    current.daemon.stop();
  }
});

test("a launch that asks to come back is not sent to a daemon that would refuse the field", async () => {
  const template = {
    id: "cat",
    workspace: "shared",
    cwd: "/tmp",
    argv: ["/bin/cat"],
    adapter: "raw",
  } as const;
  const { daemon, seen } = startRecordingDaemon([], helloWith(MANAGED_CAPABILITY.launch));
  const client = await connectTo(daemon);
  try {
    expect(
      await managed(client, {
        op: "launch",
        launchKey: "key",
        session: "run",
        seat: "writer",
        restore: true,
        template,
      }),
    ).toMatchObject({
      ok: false,
      error: { reason: `daemon does not advertise ${MANAGED_LAUNCH_RESTORE_CAPABILITY}` },
    });
    expect(seen).toEqual([]);
  } finally {
    client.close();
    daemon.stop();
  }
});

test("a scoped launch never reaches a daemon offering only ordinary managed launches", async () => {
  const { daemon, seen } = startRecordingDaemon([], helloWith(MANAGED_CAPABILITY.launch));
  const client = await connectTo(daemon);
  try {
    const reply = await managed(client, {
      op: "launch",
      launchKey: "key",
      session: "run",
      seat: "writer",
      scoped: true,
      template: { id: "cat", workspace: "shared", cwd: "/tmp", argv: ["/bin/cat"], adapter: "raw" },
    });
    expect(reply).toMatchObject({
      ok: false,
      error: { reason: `daemon does not advertise ${MANAGED_LAUNCH_SCOPED_CAPABILITY}` },
    });
    expect(seen).toEqual([]);
  } finally {
    client.close();
    daemon.stop();
  }
});

test("a daemon advertising scope cannot answer a scoped request with an ordinary launch", async () => {
  const identity = { seat: "writer", session: "run", launchKey: "key" };
  const receipt = { ...identity, status: "reserved", declaration: "cat", cwd: "/tmp", directory: "/tmp/run" };
  const { daemon } = startRecordingDaemon(
    [{ ok: true, result: receipt }],
    helloWith(MANAGED_CAPABILITY.launch, MANAGED_LAUNCH_SCOPED_CAPABILITY),
  );
  const client = await connectTo(daemon);
  try {
    const reply = await managed(client, {
      ...identity,
      op: "launch",
      scoped: true,
      template: { id: "cat", workspace: "shared", cwd: "/tmp", argv: ["/bin/cat"], adapter: "raw" },
    });
    expect(reply.ok).toBe(false);
  } finally {
    client.close();
    daemon.stop();
  }
});

test("a spawn that names a group is not sent to a daemon that would ignore it", async () => {
  const { daemon, seen } = startRecordingDaemon([], helloWith());
  const client = await connectTo(daemon);
  try {
    expect((await client.spawn({ seat: "writer", provider: "/bin/cat", group: "batch" })).ok).toBe(false);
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
