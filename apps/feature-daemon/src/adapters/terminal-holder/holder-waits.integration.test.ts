import { expect, test } from "bun:test";
import { encodeData, encodeWaitObserved } from "@seatd/holder-protocol/holder-encoders";
import type { HolderConnection } from "#features/seats/terminal-holder.port.ts";
import type { TerminalWaitObservation } from "#features/seats/terminal-wait.port.ts";
import { positive, waitFor, waitPeer } from "./_holder-wait-peer.ts";

const REQUEST = { id: 1, pid: 5150, startIdentity: "12345", cpuTicks: 42 };
const AFTER_DEADLINE_MS = 220;
const NEAR_DEADLINE_MS = 150;
const AFTER_CACHE_MS = 70;
const MAX_REQUESTS = 257;

function read(connection: HolderConnection): Promise<TerminalWaitObservation> {
  if (connection.observeInput === undefined) {
    throw new Error("The controller must expose evidence uncertainty");
  }
  return connection.observeInput(REQUEST);
}

test("a legacy holder receives no unsupported request and remains usable", async () => {
  const peer = await waitPeer({ isSupported: false });
  try {
    expect(await read(peer.connection)).toMatchObject({
      hasTerminalInputWait: false,
      reason: expect.stringContaining("capability"),
    });
    peer.connection.write(1, new TextEncoder().encode("still-live"));
    await waitFor(() => peer.messages.find((message) => message.kind === "write"));
    expect(peer.messages.some((message) => message.kind === "observeWait")).toBe(false);
  } finally {
    peer.close();
  }
});

test("correlated replies bind terminal id, PID, start, holder instance, CPU and actual sample time", async () => {
  for (const changed of [
    { id: 2 },
    { pid: 5151 },
    { startIdentity: "12346" },
    { holderInstance: "previous-holder" },
    { cpuTicks: 43 },
    { sampledAt: 1 },
  ]) {
    const peer = await waitPeer();
    try {
      const waiting = read(peer.connection);
      const request = await peer.request();
      peer.send(encodeWaitObserved({ ...positive(request, peer.clock.now()), ...changed }));
      expect(await waiting).toMatchObject({ hasTerminalInputWait: false });
    } finally {
      peer.close();
    }
  }
});

test("known input and output invalidate pending and cached reads; late evidence cannot refill them", async () => {
  const peer = await waitPeer();
  try {
    const waiting = read(peer.connection);
    const old = await peer.request();
    peer.connection.write(1, new TextEncoder().encode("input"));
    peer.send(encodeWaitObserved(positive(old, peer.clock.now())));
    expect(await waiting).toMatchObject({ hasTerminalInputWait: false });
    const next = read(peer.connection);
    peer.send(encodeWaitObserved(positive(await peer.request(1), peer.clock.now())));
    expect(await next).toMatchObject({ hasTerminalInputWait: true });
    peer.send(encodeData({ id: 1, bytes: new TextEncoder().encode("new output") }));
    await waitFor(() => peer.output[0]);
    const afterOutput = read(peer.connection);
    const request = await peer.request(2);
    peer.send(
      encodeWaitObserved({
        ...positive(request, peer.clock.now()),
        hasTerminalInputWait: false,
        cpuTicks: null,
        reason: "Network wait is unresolved.",
      }),
    );
    expect(await afterOutput).toMatchObject({ hasTerminalInputWait: false });
  } finally {
    peer.close();
  }
});

test("coalesced observations expire from request start, and a timed-out reply is never renewed", async () => {
  // The session's clock moves only here, so a loaded host delaying the socket cannot move a reply past its deadline.
  const peer = await waitPeer();
  try {
    const first = read(peer.connection);
    const same = read(peer.connection);
    const request = await peer.request();
    peer.clock.advance(NEAR_DEADLINE_MS);
    peer.send(encodeWaitObserved(positive(request, peer.clock.now())));
    expect(await first).toMatchObject({ hasTerminalInputWait: true });
    expect(await same).toMatchObject({ hasTerminalInputWait: true });
    peer.clock.advance(AFTER_CACHE_MS);
    const expired = read(peer.connection);
    const second = await peer.request(1);
    peer.clock.advance(AFTER_DEADLINE_MS);
    expect(await expired).toMatchObject({ hasTerminalInputWait: false });
    peer.send(encodeWaitObserved(positive(second, peer.clock.now())));
    const fresh = read(peer.connection);
    const third = await peer.request(2);
    peer.send(
      encodeWaitObserved({
        ...positive(third, peer.clock.now()),
        hasTerminalInputWait: false,
        cpuTicks: null,
        reason: "No input evidence.",
      }),
    );
    expect(await fresh).toMatchObject({ hasTerminalInputWait: false });
  } finally {
    peer.close();
  }
});

test("disconnect ends pending evidence, and the request budget refuses excess work", async () => {
  const peer = await waitPeer();
  const waiting: Promise<TerminalWaitObservation>[] = [];
  try {
    for (let id = 1; id <= MAX_REQUESTS; id += 1) {
      const result = peer.connection.observeInput?.({ ...REQUEST, id });
      if (result === undefined) {
        throw new Error("No observation port");
      }
      waiting.push(result);
    }
    expect(await waiting.at(-1)).toMatchObject({
      hasTerminalInputWait: false,
      reason: expect.stringContaining("budget"),
    });
  } finally {
    peer.close();
  }
  expect(
    (await Promise.all(waiting)).every(
      (observation: TerminalWaitObservation) => !observation.hasTerminalInputWait,
    ),
  ).toBe(true);
});
