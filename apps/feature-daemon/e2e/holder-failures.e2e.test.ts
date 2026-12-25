import { expect, test } from "bun:test";
import { encodeSpawned } from "@seatd/holder-protocol/holder-encoders";
import { MAX_HOLDER_FRAME_BYTES } from "@seatd/holder-protocol/holder-protocol";
import { createProcessSignals } from "@seatd/host/posix/process-signals.adapter";
import { type SessionPeerRig, sessionPeerRig } from "#adapters/terminal-holder/_holder-session-peer.ts";
import { waitFor } from "#adapters/terminal-holder/_holder-wait-peer.ts";
import { createTerminalHolderAdapter } from "#adapters/terminal-holder/terminal-holder.adapter.ts";
import { hostFacts } from "#adapters/transcripts/_process-scope-fixtures.ts";
import { specFor } from "#features/seats/_held-terminals-world.ts";
import { createHeldTerminals, DEFAULT_HOLDING_LIMITS } from "#features/seats/held-terminals.service.ts";

const ENV_ENTRY_BYTES = 65_536;
/** This test's own process, which the holder's stand-in lives in. */
const THIS_TEST_PID: number = process.pid;
const CANCELLED_RECONNECT_INDEX = 3;

async function takeOver(rig: SessionPeerRig): Promise<ReturnType<typeof createHeldTerminals>> {
  const { logger } = rig;
  const holder = createTerminalHolderAdapter({
    ...rig,
    isManaged: true,
    holderMissing: "seatd-holder.service is not running",
    logger,
  });
  const holding = createHeldTerminals({
    holder,
    clock: rig.clock,
    logger,
    limits: DEFAULT_HOLDING_LIMITS,
    // The peer that stands for the holder lives in this test's own process, whose pid its welcome names.
    processes: createProcessSignals({ facts: hostFacts() }),
  });
  const taking = holding.takeOver();
  try {
    (await rig.peer()).handOver();
    const taken = await taking;
    if (!taken.ok) {
      throw new Error(taken.error.reason);
    }
    return holding;
  } catch (error) {
    holding.detach();
    throw error;
  }
}

test("the held launcher reports an oversized spawn failure and can immediately start later work", async () => {
  await using rig = await sessionPeerRig({ holderPid: THIS_TEST_PID });
  const holding = await takeOver(rig);
  using lifetime = new DisposableStack();
  lifetime.defer(() => holding.detach());
  const spec = specFor("holder-spawn-fixture");
  const env = Object.fromEntries(
    Array.from({ length: MAX_HOLDER_FRAME_BYTES / ENV_ENTRY_BYTES + 1 }, (_unused, index) => [
      `ENTRY_${index}`,
      "x".repeat(ENV_ENTRY_BYTES),
    ]),
  );
  const failed = await holding.launcher.spawn({ ...spec, env });
  expect(failed).toMatchObject({
    ok: false,
    error: { kind: "launchFailed", reason: expect.stringContaining("too large") },
  });
  const peer = await rig.peer();
  expect(peer.messages.map((message) => message.kind)).toEqual(["hello"]);
  const starting = holding.launcher.spawn(spec);
  const request = await waitFor(() => peer.messages.find((message) => message.kind === "spawn"));
  peer.send(encodeSpawned({ request: request.request, id: 1, pid: 515_000_000 }));
  const started = await starting;
  if (!started.ok) {
    throw new Error(started.error.reason);
  }
  using process = started.value;
  process.write(new TextEncoder().encode("after refusal"), "caller");
  expect(await waitFor(() => peer.messages.find((message) => message.kind === "write"))).toMatchObject({
    id: 1,
  });
});

test("a wedged reconnect reaches outage handling, retries in the background, and respects detach", async () => {
  await using rig = await sessionPeerRig({ holderPid: THIS_TEST_PID });
  const holding = await takeOver(rig);
  using lifetime = new DisposableStack();
  lifetime.defer(() => holding.detach());
  const answers: boolean[] = [];
  holding.listen({
    stopping: (): void => undefined,
    ending: (): void => undefined,
    rebuilt: (): void => undefined,
    answered: (answer: { readonly isNew: boolean }): void => {
      answers.push(answer.isNew);
    },
  });
  const starting = holding.launcher.spawn(specFor("holder-reconnect-fixture"));
  const first = await rig.peer();
  const request = await waitFor(() => first.messages.find((message) => message.kind === "spawn"));
  first.send(encodeSpawned({ request: request.request, id: 1, pid: 515_000_000 }));
  const started = await starting;
  if (!started.ok) {
    throw new Error(started.error.reason);
  }
  using process = started.value;
  first.close();
  const silent = await rig.peer(1);
  silent.welcome();
  await waitFor(
    () => rig.logger.lines().filter((line) => line.message === "the terminal holder welcomed this daemon")[1],
  );
  rig.clock.advance(DEFAULT_HOLDING_LIMITS.reconnectWindowMs);
  await waitFor(() => silent.isClosed || undefined);
  expect(rig.clock.pendingTimers).toBe(1);
  expect(silent.messages.map((message) => message.kind)).toEqual(["hello"]);
  // While the holder process is still alive, seats survive past the reconnect window rather than being killed.
  const settledEarly = await Promise.race([
    process.exited.then(() => "exited" as const),
    Bun.sleep(10).then(() => "alive" as const),
  ]);
  expect(settledEarly).toBe("alive");
  rig.clock.advance(DEFAULT_HOLDING_LIMITS.backgroundRetryMs);
  const recovered = await rig.peer(2);
  recovered.handOver();
  await waitFor(() => answers[0] !== undefined || undefined);
  expect(answers).toEqual([false]);
  expect(await process.exited).toEqual({ code: undefined, signal: undefined });
  expect(rig.clock.pendingTimers).toBe(0);
  recovered.close();
  const cancelled = await rig.peer(CANCELLED_RECONNECT_INDEX);
  holding.detach();
  rig.clock.advance(DEFAULT_HOLDING_LIMITS.reconnectWindowMs);
  await waitFor(() => cancelled.isClosed || undefined);
  expect(rig.clock.pendingTimers).toBe(0);
  expect(answers).toEqual([false]);
});
