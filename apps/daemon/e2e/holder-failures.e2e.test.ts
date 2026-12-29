import { expect, test } from "bun:test";
import { MAX_HOLDER_FRAME_BYTES } from "@seatd/holder-protocol/holder-protocol";
import { sessionPeerRig, waitFor } from "#adapters/terminal-holder/_holder-session-peer.ts";
import { specFor } from "#features/seats/_held-terminals-world.ts";
import { DEFAULT_HOLDING_LIMITS } from "#features/seats/held-terminals.service.ts";
import { startOn, takeOver } from "./_scripted-holder.ts";

const ENV_ENTRY_BYTES = 65_536;
/** This test's own process, which the holder's stand-in lives in and whose pid its welcome names. */
const THIS_TEST_PID: number = process.pid;
const CANCELLED_RECONNECT_INDEX = 3;

test("the held launcher reports an oversized spawn failure and can immediately start later work", async () => {
  await using rig = await sessionPeerRig({ holderPid: THIS_TEST_PID });
  const holding = await takeOver(rig);
  using lifetime = new DisposableStack();
  lifetime.defer(() => holding.detach());
  const seat = "holder-spawn-fixture";
  const env = Object.fromEntries(
    Array.from({ length: MAX_HOLDER_FRAME_BYTES / ENV_ENTRY_BYTES + 1 }, (_unused, index) => [
      `ENTRY_${index}`,
      "x".repeat(ENV_ENTRY_BYTES),
    ]),
  );
  const failed = await holding.launcher.spawn({ ...specFor(seat), env });
  expect(failed).toMatchObject({
    ok: false,
    error: { kind: "launchFailed", reason: expect.stringContaining("too large") },
  });
  const peer = await rig.peer();
  expect(peer.messages.map((message) => message.kind)).toEqual(["hello"]);
  using process = await startOn(holding, { peer, seat });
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
  const first = await rig.peer();
  using process = await startOn(holding, { peer: first, seat: "holder-reconnect-fixture" });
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
