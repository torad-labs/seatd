import { expect, test } from "bun:test";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import type { DeliveryRepository } from "#features/messaging/delivery.repository.ts";
import type { StoredDelivery } from "#features/messaging/delivery.types.ts";
import { createMessagingPump } from "#features/messaging/messaging-pump.service.ts";
import { outboxOnDisk, pastes } from "./_messaging-outbox.ts";
import { accepted, createMessagingWorld, settle } from "./_messaging-world.ts";

const INTERVAL_MS = 1000;
const FIRST_RETRY_MS = 2000;
const SECOND_RETRY_MS = 4000;
const THIRD_RETRY_MS = 8000;
const CEILING_MS = 10_000;
const BACKOFF_MS: readonly number[] = [
  FIRST_RETRY_MS,
  SECOND_RETRY_MS,
  THIRD_RETRY_MS,
  CEILING_MS,
  CEILING_MS,
];

test("a slow paste holds back its own seat alone, and shutdown waits for every paste begun", async () => {
  const world = await createMessagingWorld(["builder-a", "builder-b"]);
  // Advance only the scheduler: do not time out the terminal's held echo.
  const clock = createManualClock();
  const pump = createMessagingPump({
    clock,
    logger: createMemoryLogger(),
    messaging: world.messaging,
    isReady: () => true,
  });
  const releaseA = world.terminal("builder-a").holdEcho();
  const releaseB = world.terminal("builder-b").holdEcho();
  const first = accepted(world.messaging, { recipient: "builder-a", text: "hi" });
  pump.arm();
  await settle();
  expect(clock.pendingTimers).toBe(0);
  expect(() =>
    world.outbox.transaction(() => {
      accepted(world.messaging, { recipient: "builder-b", text: "rollback" });
      throw new Error("outer transaction failed");
    }),
  ).toThrow("outer transaction failed");
  const removed = accepted(world.messaging, { recipient: "builder-b", text: "withdraw" });
  expect(world.messaging.withdraw(removed.messageId, "host")).toBe(true);
  const behind = accepted(world.messaging, { recipient: "builder-a", text: "later" });
  const other = accepted(world.messaging, { recipient: "builder-b", text: "ok" });
  expect(pastes(world)).toEqual(["builder-a: host: hi"]);
  clock.advance(0);
  await settle();
  expect(pastes(world)).toEqual(["builder-a: host: hi", "builder-b: host: ok"]);
  expect(world.outbox.get(behind.messageId)?.state).toBe("queued");

  const late = accepted(world.messaging, { recipient: "builder-b", text: "later" });
  pump.stop();
  clock.advance(INTERVAL_MS);
  expect(world.outbox.get(late.messageId)?.state).toBe("queued");
  let stopped = false;
  const shutdown = pump.settled().then(() => {
    stopped = true;
  });
  releaseB();
  await settle();
  expect(world.outbox.get(other.messageId)?.state).toBe("confirmed");
  expect(stopped).toBe(false);
  releaseA();
  await shutdown;
  expect(world.outbox.get(first.messageId)?.state).toBe("confirmed");
  expect(clock.pendingTimers).toBe(0);
});

test("a locked outbox backs off to ten seconds, but a single failed row restores normal delivery cadence", async () => {
  const { outbox: inner, faults } = outboxOnDisk();
  const disk: { isLocked: boolean } = { isLocked: false };
  const outbox: DeliveryRepository = {
    ...inner,
    listByState: (state: StoredDelivery["state"]): readonly StoredDelivery[] => {
      if (disk.isLocked) {
        throw new Error("outbox locked");
      }
      return inner.listByState(state);
    },
  };
  const world = await createMessagingWorld(["builder-a"], { openOutbox: () => outbox });
  const clock = createManualClock();
  const logger = createMemoryLogger();
  const pump = createMessagingPump({ clock, logger, messaging: world.messaging, isReady: () => true });
  const { messageId } = accepted(world.messaging, { recipient: "builder-a", text: "hi" });
  disk.isLocked = true;
  pump.arm();
  await pump.settled();
  const delayed = accepted(world.messaging, { recipient: "builder-a", text: "withdrawn" });
  expect(world.messaging.withdraw(delayed.messageId, "host")).toBe(true);
  for (const delay of BACKOFF_MS) {
    expect(logger.lines().at(-1)?.fields?.retryInMs).toBe(delay);
    const start = clock.now();
    expect(clock.runNextTimer()).toBe(true);
    expect(clock.now() - start).toBe(delay);
    await pump.settled();
  }
  expect(inner.get(messageId)?.state).toBe("queued");
  disk.isLocked = false;
  faults.isRefusingWrites = true;
  expect(clock.runNextTimer()).toBe(true);
  await pump.settled();
  expect(logger.lines().at(-1)?.fields).toMatchObject({ consecutiveFailures: 0, retryInMs: INTERVAL_MS });
  expect(pastes(world)).toEqual([]);
  faults.isRefusingWrites = false;
  clock.advance(INTERVAL_MS);
  await pump.settled();
  expect(inner.get(messageId)?.state).toBe("confirmed");
  expect(pastes(world)).toEqual(["builder-a: host: hi"]);
  expect(clock.pendingTimers).toBe(0);
  // After startup, a read failure belongs to the recipient that woke, not an idle fleet.
  const late = accepted(world.messaging, { recipient: "builder-a", text: "later" });
  disk.isLocked = true;
  clock.advance(0);
  await pump.settled();
  for (const delay of BACKOFF_MS) {
    expect(logger.lines().at(-1)?.fields?.retryInMs).toBe(delay);
    clock.advance(delay);
    await pump.settled();
  }
  disk.isLocked = false;
  expect(inner.get(late.messageId)?.state).toBe("queued");
  pump.stop();
});
