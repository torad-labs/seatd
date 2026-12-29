import { afterAll, expect, test } from "bun:test";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createDeliveryRepositorySqlite } from "#adapters/sqlite/delivery.sqlite.ts";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { createTurnInboxRepositorySqlite } from "#adapters/sqlite/turn-inbox.sqlite.ts";
import { breakableInbox, message, queueWorld } from "#features/messaging/_turn-queue-world.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import {
  type DaemonConnection,
  fillDisk,
  holdWriteLock,
  newSeatdFile,
  openDaemonConnection,
} from "./_seatd-file.ts";
import { createMessagingWorld } from "./server-world/_messaging-world.ts";

/*
 * Messages over `seatd.db` on disk when the disk refuses the write that keeps them: a full disk (SQLITE_FULL) or
 * another process holding the write lock (SQLITE_BUSY). A message the store did not keep is never acknowledged and
 * never typed: `sendMessage` answers no receipt, and the turn inbox refuses the line `store-failed`. A restart, a new
 * connection over the file, finds nothing of it. Each daemon is the real seat, screen, submit and messaging services,
 * or the real turn queue, wired as the root wires them.
 */

const builderA = seatNamed("builder-a");
/** How many times the long message says its sentence: about 15 KiB, several of SQLite's 4 KiB pages. */
const LONG_REPEATS = 400;
/** Words long enough that keeping them takes pages the full disk does not have. */
const LONG_WORDS = "Ship the branch once the checks pass. ".repeat(LONG_REPEATS);
const SHORT_WORDS = "Ship it.";

const cleanup = new DisposableStack();
afterAll(() => {
  cleanup.dispose();
});

/** Both delivery routes write to the same file. Reopening it must agree with their receipts. */
function afterRestart(path: string): { outbox: number; inbox: string | undefined } {
  using next = openSeatdDatabase({ path });
  const inbox = createTurnInboxRepositorySqlite({ database: next.database, logger: createMemoryLogger() });
  return {
    outbox: createDeliveryRepositorySqlite({ database: next.database }).listForRecipient(builderA).length,
    inbox: inbox.find(builderA, "m1")?.id,
  };
}

for (const { fault, request, reason, block } of [
  {
    fault: "a full disk",
    request: { recipient: builderA, sender: "host", text: LONG_WORDS },
    reason: "database or disk is full",
    block: (seatd: DaemonConnection): Disposable => fillDisk(seatd),
  },
  {
    fault: "a held write lock",
    request: { recipient: builderA, sender: "host", text: SHORT_WORDS, idempotencyKey: "retry-me" },
    reason: "database is locked",
    block: (_seatd: DaemonConnection, path: string): Disposable => holdWriteLock(path),
  },
]) {
  test(`${fault} leaves neither route a phantom delivery; both accept the same request once freed`, async () => {
    const path = newSeatdFile(cleanup);
    const seatd = openDaemonConnection(path, cleanup);
    const { database } = seatd;
    const outbox = await createMessagingWorld(["builder-a"], {
      openOutbox: () => createDeliveryRepositorySqlite({ database }),
    });
    const inner = createTurnInboxRepositorySqlite({ database, logger: createMemoryLogger() });
    const inbox = queueWorld({ inbox: breakableInbox(inner) });
    const caller = inbox.listener();
    const turn = message("m1", request.text);
    {
      using _blocked = block(seatd, path);
      expect(() => outbox.messaging.sendMessage(request)).toThrow(reason);
      expect(database.inTransaction).toBe(false);
      await inbox.send(turn, caller);
    }
    await outbox.pumpThrough();
    await inbox.tick();
    expect(database.inTransaction).toBe(false);
    expect(outbox.typed("builder-a")).toBe("");
    expect(caller.heard).toEqual([
      { id: "m1", receipt: "refused", reason: "store-failed", detail: expect.any(String) },
    ]);
    const failure = inbox.logger.lines().find((line) => line.level === "error");
    expect(String(failure?.fields?.error)).toContain(reason);
    expect(inbox.entry.entered()).toEqual([]);
    expect(afterRestart(path)).toEqual({ outbox: 0, inbox: undefined });

    expect(outbox.messaging.sendMessage(request).ok).toBe(true);
    await outbox.pumpThrough();
    const again = inbox.listener();
    await inbox.send(turn, again);
    await inbox.tick();
    expect(outbox.typed("builder-a").split(request.text.trimEnd())).toHaveLength(2);
    expect(outbox.pasted.map((paste) => paste.text)).toEqual([`host: ${request.text.trimEnd()}`]);
    expect(again.receiptsOf("m1")[0]).toBe("accepted");
    expect(inbox.entry.entered().map((entered) => entered.text)).toEqual([request.text]);
    expect(afterRestart(path)).toEqual({ outbox: 1, inbox: "m1" });
  });
}
