import { expect, test } from "bun:test";
import { type OldStore, withSchema21Store } from "#adapters/sqlite/_schema-21-store.ts";
import { createDeliveryRepositorySqlite } from "#adapters/sqlite/delivery.sqlite.ts";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import type { DeliveryRepository } from "#features/messaging/delivery.repository.ts";
import { sendFailureOf } from "#features/messaging/messaging-verbs.handler.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { parseSeatId } from "#kernel/seat-id.ts";
import { world } from "./_messaging-channel-world.ts";

/*
 * A caller that sent `seat_17` a keyed message under schema 21 and retries it after the upgrade to 22 must not have
 * it delivered twice: the old row kept only the seat's name, and the retry is now pinned to the episode.
 */

/** The recipient's episode 16 ran from 1000 to 2000, and 17 from 3000 on. */
const OLD_STORE: OldStore = {
  episodes: [
    { id: 16, seat: "recipient", startedAt: 1000, endedAt: 2000 },
    { id: 17, seat: "recipient", startedAt: 3000 },
  ],
  deliveries: [
    {
      messageId: "reached-16",
      recipient: "recipient",
      idempotencyKey: "k-16",
      state: "confirmed",
      enqueuedAt: 1400,
      actuatedAt: 1500,
    },
    {
      messageId: "reached-17",
      recipient: "recipient",
      idempotencyKey: "k-17",
      state: "confirmed",
      enqueuedAt: 3400,
      actuatedAt: 3500,
    },
  ],
};
/** The upgraded daemon's clock starts after every old row. */
const UPGRADED_AT = 4000;

function episode(address: string): EpisodeId {
  const parsed = parseSeatId(address);
  if (parsed === undefined) {
    throw new Error(`${address} is not a seat id`);
  }
  return parsed;
}

function withUpgradedRig(run: (rig: ReturnType<typeof world>, repository: DeliveryRepository) => void): void {
  withSchema21Store(OLD_STORE, (path) => {
    using seatd = openSeatdDatabase({ path });
    const repository = createDeliveryRepositorySqlite({ database: seatd.database });
    run(world({ repository, hasChannel: false, startMs: UPGRADED_AT }), repository);
  });
}

test("a pre-upgrade key cannot prove an episode, even when the timestamps appear to match", () => {
  withUpgradedRig((rig, repository) => {
    for (const [idempotencyKey, messageId] of [
      ["k-16", "reached-16"],
      ["k-17", "reached-17"],
    ] as const) {
      const request = { recipient: rig.seat, text: "the brief", idempotencyKey };
      const pinned = rig.messaging.sendMessage({ ...request, recipientEpisode: episode("seat_17") });
      expect(pinned).toMatchObject({ ok: false, error: { kind: "keyUncertain", messageId } });
      if (pinned.ok) {
        throw new Error("an ambiguous send was accepted");
      }
      expect(sendFailureOf(pinned.error)).toMatchObject({
        code: "BACKEND_DENIED",
        reason: expect.stringContaining(messageId),
      });
      expect(rig.messaging.sendMessage(request)).toEqual({
        ok: true,
        value: { messageId, state: "confirmed" },
      });
    }
    expect(repository.listForRecipient(rig.seat)).toHaveLength(OLD_STORE.deliveries.length);
  });
});

test("a key first sent by name after the upgrade is not the receipt of a pinned send of the same key", () => {
  withUpgradedRig((rig) => {
    const named = rig.send("the brief", "k-new");
    const pinned = rig.messaging.sendMessage({
      recipient: rig.seat,
      recipientEpisode: episode("seat_17"),
      text: "the brief",
      idempotencyKey: "k-new",
    });
    expect(pinned.ok).toBe(true);
    expect(pinned.ok && pinned.value.messageId).not.toBe(named);
    expect(pinned.ok && pinned.value.state).toBe("queued");
  });
});
