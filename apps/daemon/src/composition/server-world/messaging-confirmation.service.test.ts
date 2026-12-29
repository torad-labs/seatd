import { describe, expect, test } from "bun:test";
import { PASTE_CONFIRM_WINDOW_MS } from "#features/messaging/delivery.policy.ts";
import type { SendMessageRequest } from "#features/messaging/messaging.service.ts";
import { ok } from "#kernel/result.ts";
import { builderA, outboxOnDisk, pastes } from "./_messaging-outbox.ts";
import { accepted, createMessagingWorld, cycleFailures } from "./_messaging-world.ts";

// The messaging service's settling of a pasted row: what its short and long texts read from the
// transcript, when a row confirms or goes unverifiable, and what the outbox keeps past the window.

/** The send the last-look tests repeat, which answers from the outbox once its row is settled. */
const PING: SendMessageRequest = {
  recipient: builderA,
  sender: "host",
  text: "ping",
  idempotencyKey: "k-1",
};

describe("messaging service short messages read no transcript", () => {
  test("a message under 4 characters is enqueued, pasted and settled by its loop alone while its seat's transcript cannot be read", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    world.transcripts.append(builderA, "host: an earlier turn");
    world.transcripts.breakReads();

    const seen = accepted(world.messaging, { recipient: "builder-a", sender: "a: b", text: " yes " });
    expect(world.outbox.get(seen.messageId)?.state).toBe("queued");
    await world.pump();
    expect(world.outbox.get(seen.messageId)?.state).toBe("confirmed");
    expect(world.outbox.get(seen.messageId)?.claim).toBeUndefined();
    expect(world.outbox.get(seen.messageId)?.lastCheck).toBeUndefined();

    world.terminal("builder-a").hidePastes();
    const unseen = accepted(world.messaging, { recipient: "builder-a", text: "no" });
    await world.pumpThrough();
    expect(world.outbox.get(unseen.messageId)?.state).toBe("unverifiable");
    expect(world.outbox.get(unseen.messageId)?.lastCheck).toBeUndefined();
    expect(pastes(world)).toEqual(["builder-a: a: b: yes", "builder-a: host: no"]);

    // A later turn containing the short text cannot retroactively confirm it.
    world.transcripts.repairReads();
    world.transcripts.append(builderA, "host: not submitted");
    await world.pump();
    expect(world.outbox.get(unseen.messageId)?.state).toBe("unverifiable");
  });
});

describe("messaging service baseline taken before the paste", () => {
  test("a message of 4 characters or more still takes its baseline: an unreadable transcript refuses it at the send, and a readable one is read at the send and again before the paste", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    const turn = "host: okay";
    world.transcripts.append(builderA, turn);

    world.transcripts.breakReads();
    expect(() =>
      world.messaging.sendMessage({ recipient: builderA, sender: "host", text: "okay" }),
    ).toThrow();
    expect(world.outbox.listForRecipient(builderA)).toHaveLength(0);

    world.transcripts.repairReads();
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "okay" });
    expect(world.outbox.get(sent.messageId)?.baselineBytes).toBe(`${turn}\n`.length);
    expect(world.outbox.get(sent.messageId)?.priorMatches).toBe(1);

    // Another turn's copy lands between the send and the paste; the baseline taken before the paste counts it.
    world.transcripts.append(builderA, turn);
    await world.pump();
    expect(world.outbox.get(sent.messageId)?.baselineBytes).toBe(2 * `${turn}\n`.length);
    expect(world.outbox.get(sent.messageId)?.priorMatches).toBe(2);
    expect(world.outbox.get(sent.messageId)?.state).toBe("actuated");
    expect(pastes(world)).toEqual(["builder-a: host: okay"]);

    world.transcripts.append(builderA, `prefix ${turn}, go ahead`);
    await world.pump();
    expect(world.outbox.get(sent.messageId)?.state).toBe("confirmed");
  });

  test("a row whose seat had no transcript at the send takes its baseline just before the paste, so a copy written as it lands confirms it", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    // The agent writes each turn it takes into its transcript, before any poll can look.
    world.terminal("builder-a").onTurn((turn) => world.transcripts.append(builderA, turn));
    world.transcripts.append(builderA, "host: ping");
    world.transcripts.hideTranscript(builderA);
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });
    expect(world.outbox.get(sent.messageId)?.baselineBytes).toBeUndefined();

    world.transcripts.revealTranscript(builderA);
    await world.pump();
    expect(world.outbox.get(sent.messageId)?.state).toBe("confirmed");
    expect(world.outbox.get(sent.messageId)?.priorMatches).toBe(1);
    expect(world.outbox.get(sent.messageId)?.claim?.ordinal).toBe(2);
  });
});

describe("messaging answers past the window only what the outbox keeps", () => {
  test("a last look that finds the text but cannot read the claims answers the row still actuated, and the next cycle confirms it", async () => {
    const { outbox, faults } = outboxOnDisk();
    const world = await createMessagingWorld(["builder-a"], { openOutbox: () => outbox });
    const { messageId } = accepted(world.messaging, PING);
    await world.pump();
    expect(world.outbox.get(messageId)?.lastCheck).toBe("transcript-missing");

    world.transcripts.append(builderA, "host: ping");
    world.clock.advance(PASTE_CONFIRM_WINDOW_MS);
    faults.hasUnreadableClaims = true;
    const status = world.messaging.deliveryStatus(messageId);
    expect(status?.state).toBe("actuated");
    expect(status?.lastCheck).toBe("claims-unreadable");
    expect(world.outbox.get(messageId)).toEqual(status);
    expect(world.messaging.sendMessage(PING)).toEqual(ok({ messageId, state: "actuated" }));

    expect(await cycleFailures(world.pump())).toEqual(["the outbox cannot list the claims"]);
    expect(world.messaging.deliveryStatus(messageId)?.state).toBe("actuated");

    faults.hasUnreadableClaims = false;
    expect(await cycleFailures(world.pump())).toEqual([]);
    expect(world.messaging.deliveryStatus(messageId)?.state).toBe("confirmed");
    expect(world.messaging.deliveryStatus(messageId)?.lastCheck).toBeUndefined();
    expect(world.messaging.sendMessage(PING)).toEqual(ok({ messageId, state: "confirmed" }));
  });

  test("a last look whose write throws answers the stored row unchanged, and the next cycle reports the failure and settles it", async () => {
    const { outbox, faults } = outboxOnDisk();
    const world = await createMessagingWorld(["builder-a"], { openOutbox: () => outbox });
    const { messageId } = accepted(world.messaging, PING);
    await world.pump();
    const stored = world.outbox.get(messageId);
    expect(stored?.state).toBe("actuated");

    world.transcripts.append(builderA, "host: ping");
    world.clock.advance(PASTE_CONFIRM_WINDOW_MS);
    faults.isRefusingWrites = true;
    expect(world.messaging.deliveryStatus(messageId)).toEqual(stored);
    expect(world.messaging.sendMessage(PING)).toEqual(ok({ messageId, state: "actuated" }));

    expect(await cycleFailures(world.pump())).toEqual(["the outbox cannot be written"]);
    expect(world.outbox.get(messageId)).toEqual(stored);

    faults.isRefusingWrites = false;
    expect(await cycleFailures(world.pump())).toEqual([]);
    expect(world.messaging.deliveryStatus(messageId)?.state).toBe("confirmed");
    expect(world.outbox.get(messageId)?.state).toBe("confirmed");
  });
});
