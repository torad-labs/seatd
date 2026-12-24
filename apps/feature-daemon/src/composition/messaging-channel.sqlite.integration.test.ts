import { expect, test } from "bun:test";
import { createDeliveryRepositorySqlite } from "#adapters/sqlite/delivery.sqlite.ts";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import type { MessageChannelOutcome } from "#features/messaging/message-channel.port.ts";
import { enqueue, world } from "./_messaging-channel-world.ts";

test("a native zero-byte hold survives reopening SQLite and remains safe to send", async () => {
  using db = openSeatdDatabase({ path: ":memory:" });
  const repository = createDeliveryRepositorySqlite({ database: db.database });
  const first = world({
    repository,
    outcome: { kind: "refused", reason: "observation incomplete", retryable: true },
  });
  const id = first.send("native message whose first connection wrote no bytes");
  await first.messaging.pump();
  expect(repository.get(id)?.state).toBe("actuating");
  expect(repository.get(id)?.heldAt).toBeDefined();
  expect(repository.get(id)?.holdReason).toBeUndefined();
  const restarted = world({ repository: createDeliveryRepositorySqlite({ database: db.database }) });
  await restarted.messaging.pump();
  expect(restarted.messaging.deliveryStatus(id)?.state).toBe("confirmed");
  expect(repository.get(id)?.nativeSessionId).toBe("native-recipient-session");
  expect(restarted.channelMessages).toEqual(["host: native message whose first connection wrote no bytes"]);
  expect(restarted.terminal.turns).toEqual([]);
});

const COLD_START_MS = 30_000;
const INITIAL_TIME_MS = 1000;
test("a persisted zero-byte hold outlives restart pacing and sends when the real pacer permits it", async () => {
  using db = openSeatdDatabase({ path: ":memory:" });
  const repository = createDeliveryRepositorySqlite({ database: db.database });
  const pacing = { minIntervalMs: 2000, duplicateWindowMs: COLD_START_MS };
  const first = world({
    repository,
    pacing,
    outcome: { kind: "refused", reason: "observation incomplete", retryable: true },
  });
  const id = first.send("a held native message waits through restart cold start");
  first.advance(COLD_START_MS);
  await first.messaging.pump();
  const held = repository.get(id);
  expect(held?.state).toBe("actuating");
  expect(held?.holdReason).toBeUndefined();
  expect(held?.heldAt).toBe(INITIAL_TIME_MS + COLD_START_MS);

  const restarted = world({
    repository: createDeliveryRepositorySqlite({ database: db.database }),
    pacing,
    startMs: INITIAL_TIME_MS + COLD_START_MS,
  });
  restarted.advance(RETRY_WINDOW_PASSED_MS);
  await restarted.messaging.pump();
  expect(repository.get(id)).toEqual(held);
  restarted.advance(COLD_START_MS - RETRY_WINDOW_PASSED_MS);
  await restarted.messaging.pump();
  expect(restarted.messaging.deliveryStatus(id)?.state).toBe("confirmed");
  expect(repository.get(id)?.nativeSessionId).toBe("native-recipient-session");
  expect(restarted.channelMessages).toEqual(["host: a held native message waits through restart cold start"]);
  expect(restarted.terminal.turns).toEqual([]);
});

const RETRY_WINDOW_PASSED_MS = 20_001;
test("a persistent no-byte native refusal eventually fails without touching the editor", async () => {
  using db = openSeatdDatabase({ path: ":memory:" });
  const outcome: MessageChannelOutcome = { kind: "refused", reason: "inbox unavailable", retryable: true };
  const rig = world({ repository: createDeliveryRepositorySqlite({ database: db.database }), outcome });
  const id = rig.send("unreachable native recipient");
  await rig.messaging.pump();
  rig.advance(RETRY_WINDOW_PASSED_MS);
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(id)?.state).toBe("failed");
  expect(rig.terminal.turns).toEqual([]);
});

test("uncertainty survives SQLite reopening without replay and never holds up an explicit user turn", async () => {
  using db = openSeatdDatabase({ path: ":memory:" });
  const first = world({
    repository: createDeliveryRepositorySqlite({ database: db.database }),
    outcome: { kind: "uncertain", reason: "connection lost after write" },
    maxOutstanding: 1,
  });
  const id = first.send("native message whose bytes might already be received");
  await first.messaging.pump();
  const restarted = world({
    repository: createDeliveryRepositorySqlite({ database: db.database }),
    maxOutstanding: 1,
  });
  const peer = restarted.send("later peer message awaiting a safe outstanding slot");
  const user = enqueue(restarted.messaging, {
    recipient: restarted.seat,
    text: "my own instructions",
    delivery: "terminal",
  });
  await restarted.messaging.pump();
  expect(restarted.messaging.deliveryStatus(id)?.state).toBe("unverifiable");
  expect(restarted.messaging.deliveryStatus(peer)?.state).toBe("confirmed");
  expect(restarted.messaging.deliveryStatus(user)?.state).toBe("confirmed");
  expect(restarted.channelMessages).toEqual(["host: later peer message awaiting a safe outstanding slot"]);
  expect(restarted.terminal.turns).toEqual(["host: my own instructions"]);
});
