import { expect, test } from "bun:test";
import {
  encodeData,
  encodeHeldEnd,
  encodeHolderMessage,
  encodeRefused,
  encodeReplayData,
  encodeReplayEnd,
  encodeSpawned,
  encodeSpawnFailed,
  encodeTerminal,
} from "@seatd/holder-protocol/holder-encoders";
import { MAX_HOLDER_FRAME_BYTES, OUTPUT_GAP_CAPABILITY } from "@seatd/holder-protocol/holder-protocol";
import type { TerminalSpawn } from "#features/seats/terminal-holder.port.ts";
import { type SessionPeerRig, sessionPeerRig } from "./_holder-session-peer.ts";
import { waitFor } from "./_holder-wait-peer.ts";
import { openSession } from "./holder-session.ts";

const HANDOVER_MS = 1000;
const ENV_ENTRY_BYTES = 65_536;

function connect(rig: SessionPeerRig): ReturnType<typeof openSession> {
  return openSession({
    ...rig,
    deadline: rig.clock.monotonicMs() + HANDOVER_MS,
  });
}

/** The failure must settle while the peer remains open, rather than relying on fixture teardown. */
async function settled<T>(promise: Promise<T>): Promise<T> {
  const answer: {
    value?: { readonly ok: true; readonly result: T } | { readonly ok: false; readonly error: unknown };
  } = {};
  void promise.then(
    (result) => {
      answer.value = { ok: true, result };
    },
    (error: unknown) => {
      answer.value = { ok: false, error };
    },
  );
  const outcome = await waitFor(() => answer.value);
  if (!outcome.ok) {
    throw outcome.error;
  }
  return outcome.result;
}

function spawnRequest(rig: SessionPeerRig): TerminalSpawn {
  return {
    argv: ["arbitrary-command", "literal;argument"],
    cwd: rig.rootDir,
    env: {},
    size: { cols: 80, rows: 24 },
    terminalName: "xterm-256color",
    tag: { fixture: true },
  };
}

test("a legacy holder that cannot report gaps keeps its raw replay", async () => {
  await using rig = await sessionPeerRig();
  const connecting = connect(rig);
  const peer = await rig.peer();
  peer.handOver();
  const connected = await connecting;
  if (!connected.ok) {
    throw new Error(connected.error.reason);
  }
  const bytes = new TextEncoder().encode("x");
  connected.value.checkpoint(1, { offset: 1, size: { cols: 80, rows: 24 }, screen: bytes });
  connected.value.write(1, bytes);
  await waitFor(() => peer.messages.find((frame) => frame.kind === "write"));
  expect(connected.value.identity.isProtected).toBe(false);
  expect(peer.messages.map((frame) => frame.kind)).toEqual(["hello", "write"]);
  connected.value.detach();
});

test("a negotiated gap is heard before the surviving bytes for that terminal", async () => {
  await using rig = await sessionPeerRig();
  const heard: string[] = [];
  const connecting = openSession({
    ...rig,
    deadline: rig.clock.monotonicMs() + HANDOVER_MS,
    events: {
      ...rig.events,
      outputGap: (id: number): number => heard.push(`gap ${id}`),
      output: (id: number, bytes: Uint8Array): number =>
        heard.push(`${id} ${new TextDecoder().decode(bytes)}`),
    },
  });
  const peer = await rig.peer();
  expect(peer.messages.find((frame) => frame.kind === "hello")?.capabilities).toContain(
    OUTPUT_GAP_CAPABILITY,
  );
  peer.welcome(1, [OUTPUT_GAP_CAPABILITY]);
  peer.send(encodeHeldEnd());
  const connected = await connecting;
  if (!connected.ok) {
    throw new Error(connected.error.reason);
  }
  peer.send(encodeHolderMessage({ kind: "outputGap", id: 1 }));
  peer.send(encodeData({ id: 1, bytes: new TextEncoder().encode("tail") }));
  await waitFor(() => heard[1]);
  expect(heard).toEqual(["gap 1", "1 tail"]);
  connected.value.detach();
});

test("an oversized accumulated environment is refused, and later valid spawns still settle", async () => {
  await using rig = await sessionPeerRig();
  const connecting = connect(rig);
  const peer = await rig.peer();
  peer.handOver();
  const connected = await connecting;
  if (!connected.ok) {
    throw new Error(connected.error.reason);
  }
  const connection = connected.value;
  const request = spawnRequest(rig);
  const env = Object.fromEntries(
    Array.from({ length: MAX_HOLDER_FRAME_BYTES / ENV_ENTRY_BYTES + 1 }, (_unused, index) => [
      `ENTRY_${index}`,
      "x".repeat(ENV_ENTRY_BYTES),
    ]),
  );
  expect(await settled(connection.spawn({ ...request, env }))).toMatchObject({
    ok: false,
    error: { reason: expect.stringContaining("too large") },
  });
  expect(peer.messages.filter((message) => message.kind === "spawn")).toHaveLength(0);
  expect(peer.isClosed).toBe(false);

  const refused = connection.spawn(request);
  const first = await waitFor(() => peer.messages.find((message) => message.kind === "spawn"));
  peer.send(encodeSpawnFailed({ request: first.request, reason: "fixture refusal" }));
  expect(await refused).toEqual({ ok: false, error: { reason: "fixture refusal" } });
  const good = connection.spawn(request);
  const next = await waitFor(() =>
    peer.messages.find((message) => message.kind === "spawn" && message.request !== first.request),
  );
  if (next.kind !== "spawn") {
    throw new Error("The fixture needs the next spawn");
  }
  peer.send(encodeSpawned({ request: next.request, id: 1, pid: 5150 }));
  expect(await good).toEqual({ ok: true, value: { id: 1, pid: 5150 } });
  const closing = connection.spawn(request);
  peer.close();
  expect(await settled(closing)).toMatchObject({
    ok: false,
    error: { reason: expect.stringContaining("connection") },
  });
});

test.each(["greeting", "handing"])(
  "a silent %s expires at its handover deadline and permits a new session",
  async (phase) => {
    await using rig = await sessionPeerRig();
    const connecting = connect(rig);
    const peer = await rig.peer();
    if (phase === "handing") {
      rig.clock.advance(HANDOVER_MS / 2);
      peer.welcome();
      await waitFor(() =>
        rig.logger.lines().find((line) => line.message === "the terminal holder welcomed this daemon"),
      );
    }
    rig.clock.advance(HANDOVER_MS - rig.clock.monotonicMs() - 1);
    expect(rig.clock.pendingTimers).toBe(1);
    expect(peer.isClosed).toBe(false);
    rig.clock.advance(1);
    expect(await settled(connecting)).toMatchObject({
      ok: false,
      error: { kind: "unreachable", reason: expect.stringContaining("deadline") },
    });
    await waitFor(() => peer.isClosed || undefined);
    expect(rig.clock.pendingTimers).toBe(0);
    expect(rig.disconnected).toEqual([]);
    expect(peer.messages.map((message) => message.kind)).toEqual(["hello"]);

    const retrying = connect(rig);
    const retry = await rig.peer(1);
    retry.handOver();
    const reconnected = await retrying;
    if (!reconnected.ok) {
      throw new Error(reconnected.error.reason);
    }
    reconnected.value.write(1, new TextEncoder().encode("still usable"));
    await waitFor(() => retry.messages.find((message) => message.kind === "write"));
    reconnected.value.detach();
    expect(rig.clock.pendingTimers).toBe(0);
  },
);

test("a completed handover keeps its replay and cancels the deadline for the live connection", async () => {
  await using rig = await sessionPeerRig();
  const connecting = connect(rig);
  const peer = await rig.peer();
  peer.welcome();
  const replay = new TextEncoder().encode("held output");
  peer.send(
    encodeTerminal({
      id: 7,
      pid: 5150,
      cols: 80,
      rows: 24,
      tag: { fixture: true },
      spawnedAt: 1,
      offset: replay.byteLength,
      exit: undefined,
      replay: { cols: 80, rows: 24, isTruncated: false },
    }),
  );
  peer.send(encodeReplayData({ id: 7, bytes: replay }));
  peer.send(encodeReplayEnd({ id: 7 }));
  // Complete the same handover after its replay, without another welcome.
  peer.send(encodeHeldEnd());
  const connected = await connecting;
  if (!connected.ok) {
    throw new Error(connected.error.reason);
  }
  expect(connected.value.held).toMatchObject([
    { id: 7, pid: 5150, replay: { steps: [{ kind: "output", bytes: replay }] } },
  ]);
  expect(rig.clock.pendingTimers).toBe(0);
  rig.clock.advance(HANDOVER_MS * 2);
  peer.send(encodeData({ id: 7, bytes: replay }));
  await waitFor(() => rig.output[0]);
  expect(rig.disconnected).toEqual([]);
  connected.value.detach();
  await waitFor(() => peer.isClosed || undefined);
  expect(peer.messages.map((message) => message.kind)).toEqual(["hello", "detach"]);
});

test.each(["refused", "protocol", "closed"])("a %s handover settles and clears its timer", async (ending) => {
  await using rig = await sessionPeerRig();
  const connecting = connect(rig);
  const peer = await rig.peer();
  if (ending === "refused") {
    peer.send(encodeRefused({ reason: "fixture refused the token" }));
  } else if (ending === "protocol") {
    peer.welcome(2);
  } else {
    peer.close();
  }
  const answer = await settled(connecting);
  let kind = "refused";
  if (ending === "closed") {
    kind = "unreachable";
  }
  expect(answer).toMatchObject({
    ok: false,
    error: { kind },
  });
  expect(rig.clock.pendingTimers).toBe(0);
  rig.clock.advance(HANDOVER_MS * 2);
  expect(rig.disconnected).toEqual([]);
  await waitFor(() => peer.isClosed || undefined);
});

test("a throwing seat output callback is isolated and does not drop the shared holder connection", async () => {
  await using rig = await sessionPeerRig();
  const received: number[] = [];
  const connecting = openSession({
    ...rig,
    deadline: rig.clock.monotonicMs() + HANDOVER_MS,
    events: {
      ...rig.events,
      output: (id: number, chunk: Uint8Array): void => {
        if (id === 1) {
          throw new Error("bad seat output callback");
        }
        received.push(id);
        rig.events.output(id, chunk);
      },
    },
  });
  const peer = await rig.peer();
  peer.handOver();
  const connected = await connecting;
  if (!connected.ok) {
    throw new Error(connected.error.reason);
  }
  const bytes = new TextEncoder().encode("hello");
  peer.send(encodeData({ id: 1, bytes }));
  peer.send(encodeData({ id: 2, bytes }));
  await waitFor(() => {
    if (received.includes(2)) {
      return true;
    }
  });
  expect(rig.disconnected).toEqual([]);
  expect(peer.isClosed).toBe(false);
  expect(rig.logger.errors()).toContain("handling a frame from the terminal holder threw; isolating frame");
  await connected.value.detachAndDrain?.(HANDOVER_MS);
  await waitFor(() => peer.isClosed || undefined);
  expect(peer.messages.map((message) => message.kind)).toEqual(["hello", "detach"]);
});
