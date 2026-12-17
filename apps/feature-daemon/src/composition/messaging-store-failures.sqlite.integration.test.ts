import { afterAll, describe, expect, test } from "bun:test";
import { createDeliveryRepositorySqlite } from "#adapters/sqlite/delivery.sqlite.ts";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { createTurnInboxRepositorySqlite } from "#adapters/sqlite/turn-inbox.sqlite.ts";
import {
  breakableInbox,
  message,
  type QueueWorld,
  queueWorld,
} from "#features/messaging/_turn-queue-world.ts";
import type { StoredDelivery } from "#features/messaging/delivery.types.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import {
  type DaemonConnection,
  fillDisk,
  holdWriteLock,
  newSeatdFile,
  openDaemonConnection,
} from "./_seatd-file.ts";
import { createMessagingWorld, type MessagingWorld, seatName } from "./server-world/_messaging-world.ts";

/*
 * Messages over `seatd.db` on disk when the disk refuses the write that keeps them: a full disk (SQLITE_FULL) or
 * another process holding the write lock (SQLITE_BUSY). A message the store did not keep is never acknowledged and
 * never typed: `sendMessage` answers no receipt, and the turn inbox refuses the line `store-failed`. A restart, a new
 * connection over the file, finds nothing of it. Each daemon is the real seat, screen, submit and messaging services,
 * or the real turn queue, wired as the root wires them.
 */

const builderA = seatName("builder-a");
/** How many times the long message says its sentence: about 15 KiB, several of SQLite's 4 KiB pages. */
const LONG_REPEATS = 400;
/** Words long enough that keeping them takes pages the full disk does not have. */
const LONG_WORDS = "Ship the branch once the checks pass. ".repeat(LONG_REPEATS);
const SHORT_WORDS = "Ship it.";

const cleanup = new DisposableStack();
afterAll(() => {
  cleanup.dispose();
});

/** The outbox rows for builder-a, as a daemon started over the file next reads them. */
function outboxAfterRestart(path: string): readonly StoredDelivery[] {
  using next = openSeatdDatabase({ path });
  return createDeliveryRepositorySqlite({ database: next.database }).listForRecipient(builderA);
}

interface Outbox {
  readonly path: string;
  readonly seatd: DaemonConnection;
  readonly world: MessagingWorld;
}

/** A daemon booted to ready with builder-a spawned, its outbox `seatd.db` on disk. */
async function outboxOnDisk(): Promise<Outbox> {
  const path = newSeatdFile(cleanup);
  const seatd = openDaemonConnection(path, cleanup);
  const world = await createMessagingWorld(["builder-a"], {
    openOutbox: () => createDeliveryRepositorySqlite({ database: seatd.database }),
  });
  return { path, seatd, world };
}

describe("sendMessage while the disk refuses the outbox's insert", () => {
  test("a full disk: no receipt, nothing typed, and nothing a restart finds", async () => {
    const outbox = await outboxOnDisk();

    {
      using _full = fillDisk(outbox.seatd);
      expect(() => outbox.world.messaging.sendMessage({ recipient: "builder-a", text: LONG_WORDS })).toThrow(
        "database or disk is full",
      );
    }
    await outbox.world.pumpThrough();

    expect(outbox.seatd.database.inTransaction).toBe(false);
    expect(outbox.world.typed("builder-a")).not.toContain("Ship the branch");
    expect(outboxAfterRestart(outbox.path)).toEqual([]);
  });

  test("a held write lock: no receipt, nothing typed; the same send once it is free is kept and typed once", async () => {
    const outbox = await outboxOnDisk();
    const request = { recipient: "builder-a", text: SHORT_WORDS, idempotencyKey: "retry-me" };

    {
      using _locked = holdWriteLock(outbox.path);
      expect(() => outbox.world.messaging.sendMessage(request)).toThrow("database is locked");
    }
    await outbox.world.pumpThrough();
    expect(outbox.world.typed("builder-a")).not.toContain(SHORT_WORDS);
    expect(outboxAfterRestart(outbox.path)).toEqual([]);

    expect(outbox.world.messaging.sendMessage(request).ok).toBe(true);
    await outbox.world.pumpThrough();
    expect(outbox.world.typed("builder-a").split(SHORT_WORDS)).toHaveLength(2);
    expect(outboxAfterRestart(outbox.path)).toHaveLength(1);
  });
});

interface Inbox {
  readonly path: string;
  readonly seatd: DaemonConnection;
  readonly world: QueueWorld;
}

/** builder-a's turn queue over the turn inbox in `seatd.db` on disk. */
function inboxOnDisk(): Inbox {
  const path = newSeatdFile(cleanup);
  const seatd = openDaemonConnection(path, cleanup);
  const inner = createTurnInboxRepositorySqlite({ database: seatd.database, logger: createMemoryLogger() });
  return { path, seatd, world: queueWorld({ inbox: breakableInbox(inner) }) };
}

/** The SQLite error the turn queue logged when its store refused the message. */
function storeErrorOf(world: QueueWorld): string {
  return String(world.logger.lines().find((line) => line.level === "error")?.fields?.error);
}

/** What the turn inbox in the file holds of builder-a's message `id`, as a daemon started over it next reads it. */
function inboxRowAfterRestart(path: string, id: string): unknown {
  using next = openSeatdDatabase({ path });
  return createTurnInboxRepositorySqlite({ database: next.database, logger: createMemoryLogger() }).find(
    builderA,
    id,
  );
}

describe("a turn inbox message while the disk refuses its insert", () => {
  test("a held write lock: refused store-failed to its connection, never typed, and nothing a restart finds", async () => {
    const inbox = inboxOnDisk();
    const caller = inbox.world.listener();

    {
      using _locked = holdWriteLock(inbox.path);
      await inbox.world.send(message("m1", SHORT_WORDS), caller);
    }
    await inbox.world.tick();

    expect(caller.heard).toEqual([
      { id: "m1", receipt: "refused", reason: "store-failed", detail: expect.any(String) },
    ]);
    expect(storeErrorOf(inbox.world)).toContain("database is locked");
    expect(inbox.world.entry.entered()).toEqual([]);
    expect(inboxRowAfterRestart(inbox.path, "m1")).toBeUndefined();
  });

  test("a full disk: refused store-failed, never typed; sent again once there is room, it is accepted and typed once", async () => {
    const inbox = inboxOnDisk();
    const caller = inbox.world.listener();

    {
      using _full = fillDisk(inbox.seatd);
      await inbox.world.send(message("m1", LONG_WORDS), caller);
    }
    await inbox.world.tick();
    expect(caller.receiptsOf("m1")).toEqual(["refused"]);
    expect(storeErrorOf(inbox.world)).toContain("database or disk is full");
    expect(inbox.world.entry.entered()).toEqual([]);
    expect(inboxRowAfterRestart(inbox.path, "m1")).toBeUndefined();

    const again = inbox.world.listener();
    await inbox.world.send(message("m1", LONG_WORDS), again);
    await inbox.world.tick();
    expect(again.receiptsOf("m1")[0]).toBe("accepted");
    expect(inbox.world.entry.entered().map((entered) => entered.text)).toEqual([LONG_WORDS]);
  });
});
