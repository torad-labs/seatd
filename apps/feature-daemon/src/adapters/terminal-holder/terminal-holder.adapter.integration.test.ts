import { expect, test } from "bun:test";
import { sessionPeerRig } from "./_holder-session-peer.ts";
import { waitFor } from "./_holder-wait-peer.ts";
import { createTerminalHolderAdapter } from "./terminal-holder.adapter.ts";

const START_DEADLINE_MS = 10_000;
const START_POLL_MS = 100;
/** A managed daemon's failure begins with the words its platform gave for a missing holder. */
const MANAGED_HOLDER_MISSING =
  /^seatd-holder[.]service is not running: nothing answered at .* within 10000 ms/u;

test("startup includes a connected silent peer in its original ten-second budget", async () => {
  await using rig = await sessionPeerRig();
  const adapter = createTerminalHolderAdapter({
    ...rig,
    isManaged: true,
    holderMissing: "seatd-holder.service is not running",
  });
  const connecting = adapter.connect(rig.events);
  const peer = await rig.peer();
  peer.welcome();
  await waitFor(() =>
    rig.logger.lines().find((line) => line.message === "the terminal holder welcomed this daemon"),
  );
  rig.clock.advance(START_DEADLINE_MS);
  expect(await connecting).toMatchObject({
    ok: false,
    error: {
      kind: "unreachable",
      reason: expect.stringMatching(MANAGED_HOLDER_MISSING),
    },
  });
  expect(rig.clock.monotonicMs()).toBe(START_DEADLINE_MS);
  expect(rig.clock.pendingTimers).toBe(0);
  await waitFor(() => peer.isClosed || undefined);
});

test("startup retries share the remaining budget when the next peer never completes handover", async () => {
  await using rig = await sessionPeerRig();
  const adapter = createTerminalHolderAdapter({
    ...rig,
    isManaged: true,
    holderMissing: "seatd-holder.service is not running",
  });
  const connecting = adapter.connect(rig.events);
  const first = await rig.peer();
  first.close();
  const next: { peer?: Awaited<ReturnType<typeof rig.peer>>; error?: unknown } = {};
  void rig.peer(1).then(
    (accepted) => {
      next.peer = accepted;
    },
    (error: unknown) => {
      next.error = error;
    },
  );
  const peer = await waitFor(() => {
    if (next.error !== undefined) {
      throw next.error;
    }
    rig.clock.advance(START_POLL_MS);
    return next.peer;
  });
  peer.welcome();
  await waitFor(() =>
    rig.logger.lines().find((line) => line.message === "the terminal holder welcomed this daemon"),
  );
  expect(rig.clock.monotonicMs()).toBeGreaterThan(0);
  rig.clock.advance(START_DEADLINE_MS - rig.clock.monotonicMs());
  expect(await connecting).toMatchObject({
    ok: false,
    error: { kind: "unreachable", reason: expect.stringContaining("deadline") },
  });
  expect(rig.clock.monotonicMs()).toBe(START_DEADLINE_MS);
  expect(rig.clock.pendingTimers).toBe(0);
});

test("a silent reconnect returns unreachable and a later connection remains usable", async () => {
  await using rig = await sessionPeerRig();
  const adapter = createTerminalHolderAdapter({
    ...rig,
    isManaged: true,
    holderMissing: "seatd-holder.service is not running",
  });
  const starting = adapter.connect(rig.events);
  const first = await rig.peer();
  first.handOver();
  const initial = await starting;
  if (!initial.ok) {
    throw new Error(initial.error.reason);
  }
  initial.value.detach();
  const reconnecting = adapter.connect(rig.events);
  const silent = await rig.peer(1);
  silent.welcome();
  await waitFor(
    () => rig.logger.lines().filter((line) => line.message === "the terminal holder welcomed this daemon")[1],
  );
  rig.clock.advance(START_DEADLINE_MS);
  expect(await reconnecting).toMatchObject({
    ok: false,
    error: { kind: "unreachable", reason: expect.stringContaining("deadline") },
  });
  expect(rig.clock.pendingTimers).toBe(0);
  await waitFor(() => silent.isClosed || undefined);
  const retrying = adapter.connect(rig.events);
  const next = await rig.peer(2);
  next.handOver();
  const retried = await retrying;
  if (!retried.ok) {
    throw new Error(retried.error.reason);
  }
  retried.value.write(1, new TextEncoder().encode("after reconnect"));
  await waitFor(() => next.messages.find((message) => message.kind === "write"));
  expect(rig.clock.pendingTimers).toBe(0);
  retried.value.detach();
});
