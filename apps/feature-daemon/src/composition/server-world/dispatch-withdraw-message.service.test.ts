import { expect, test } from "bun:test";
import { MAX_WAIT_MS } from "@seatd/protocol/waits";
import type { StoredDelivery } from "#features/messaging/delivery.types.ts";
import { unknownMessageFailure } from "#features/messaging/messaging-verbs.handler.ts";
import type { Principal } from "#kernel/principal.ts";
import type { FeatureServices } from "#server/feature-ports.port.ts";
import type { VerbExtension } from "#server/verb-extension.port.ts";
import { createMessageWithdrawal } from "../../extensions/message-withdrawal/message-withdrawal.service.ts";
import {
  asBuilder,
  attached,
  builder,
  gym,
  type Harness,
  harness,
  host,
  orchestrator,
  queuedRow,
  refusalOf,
  replyOf,
  reviewer,
  settle,
  stringAt,
  typedInto,
} from "./_dispatch-world.ts";
import type { MemoryFeaturesOptions } from "./feature-ports.memory.ts";

/* Taking back a queued message (`withdrawMessage`): who may, while nothing of it was sent, and what it is then. */

function withdrawing(options: MemoryFeaturesOptions = {}): Harness {
  const extension = (features: FeatureServices): VerbExtension =>
    createMessageWithdrawal({ features, unknownMessage: unknownMessageFailure });
  return harness({ ...options, extensions: [extension] });
}

/** A world whose outbox holds gym's message to the builder seat, changed as given. */
function holding(changes: Partial<StoredDelivery> = {}): { world: Harness; messageId: string } {
  const world = withdrawing();
  const row = { ...queuedRow(), ...changes };
  world.features.deliveries.insert(row);
  return { world, messageId: row.messageId };
}

function rowOf(world: Harness, messageId: string): StoredDelivery {
  const row = world.features.deliveries.get(messageId);
  if (row === undefined) {
    throw new Error("the outbox lost the message");
  }
  return row;
}

test("a message nothing was sent of is taken back by its sender or the host, and says so from then on", async () => {
  const cases: readonly { caller: Principal; changes: Partial<StoredDelivery>; by: string }[] = [
    { caller: gym, changes: {}, by: "its sender" },
    { caller: host, changes: {}, by: "the host" },
    { caller: asBuilder, changes: { sender: "builder-a", recipient: reviewer }, by: "its sender" },
    { caller: gym, changes: { state: "actuating", heldAt: 1, holdReason: "modal-held" }, by: "its sender" },
  ];
  for (const { caller, changes, by } of cases) {
    const { world, messageId } = holding(changes);
    const answer = replyOf(await world.as(caller).run("withdrawMessage", { messageId }));
    expect(answer).toEqual({ messageId, withdrawn: true });
    expect(replyOf(await world.run("deliveryStatus", { messageId }))).toMatchObject({
      state: "failed",
      failureReason: `withdrawn by ${by}: nothing was sent`,
      failureKind: "withdrawn",
      waitsFor: null,
    });
    // Asked for again, as after an answer that was lost, it is withdrawn still.
    expect(replyOf(await world.as(caller).run("withdrawMessage", { messageId }))).toEqual(answer);
  }
});

test("nobody but its sender and the host takes a message back", async () => {
  for (const caller of [orchestrator, asBuilder, attached]) {
    const { world, messageId } = holding();
    const refusal = refusalOf(await world.as(caller).run("withdrawMessage", { messageId }));
    expect(refusal.code, caller.kind).toBe("PRINCIPAL_DENIED");
    expect(world.features.deliveries.get(messageId)?.state, caller.kind).toBe("queued");
  }
});

test("a message at its seat, sent, or failed already stays as it is, and the refusal says which", async () => {
  const cases: readonly [Partial<StoredDelivery>, string][] = [
    [{ state: "actuated" }, "was sent already"],
    [{ state: "confirmed" }, "was sent already"],
    [{ state: "unverifiable" }, "was sent already"],
    [{ state: "failed", failureReason: "seat gone" }, "has failed already (seat gone)"],
  ];
  for (const [changes, says] of cases) {
    const { world, messageId } = holding(changes);
    const before = world.features.deliveries.get(messageId);
    const refusal = refusalOf(await world.as(gym).run("withdrawMessage", { messageId }));
    expect(refusal).toEqual({ code: "BACKEND_DENIED", reason: expect.stringContaining(says) });
    expect(world.features.deliveries.get(messageId)).toEqual(before);
  }
});

test("a message at its seat is waited for: taken back once it is back unsent, and not once it was sent", async () => {
  const outcomes = [
    ["queued", { kind: "reply", result: { withdrawn: true } }],
    ["actuated", { kind: "refused", failure: { reason: expect.stringContaining("was sent already") } }],
  ] as const;
  for (const [becomes, answered] of outcomes) {
    const { world, messageId } = holding({ state: "actuating" });
    let isAnswered = false;
    const asked = world
      .as(gym)
      .run("withdrawMessage", { messageId })
      .finally(() => {
        isAnswered = true;
      });
    await settle();
    expect(isAnswered, becomes).toBe(false);
    world.features.deliveries.update({ ...rowOf(world, messageId), state: becomes });
    expect(await asked, becomes).toMatchObject(answered);
  }
});

test("a message still at its seat when the wait ends stays as it is, and the refusal says so", async () => {
  const { world, messageId } = holding({ state: "actuating" });
  const asked = world.as(gym).run("withdrawMessage", { messageId });
  await settle();
  world.features.clock.advance(MAX_WAIT_MS);
  expect(refusalOf(await asked)).toEqual({
    code: "BACKEND_DENIED",
    reason: expect.stringContaining("still being typed or handed over"),
  });
  expect(rowOf(world, messageId).state).toBe("actuating");
});

test("an unknown id and a call that names none are refused", async () => {
  const world = withdrawing();
  expect(refusalOf(await world.run("withdrawMessage", { messageId: "m-0" }))).toEqual(
    unknownMessageFailure(),
  );
  expect(refusalOf(await world.run("withdrawMessage", undefined)).code).toBe("MALFORMED");
});

test("a message sent through the verb and withdrawn is never typed", async () => {
  const world = withdrawing();
  await world.features.spawnSeat("builder-a");
  const sent = replyOf(
    await world.as(gym).run("sendMessage", { seat: "builder-a", text: "never mind this" }),
  );
  const messageId = stringAt(sent, "messageId");
  await world.as(gym).run("withdrawMessage", { messageId });
  await world.features.drive(world.features.messaging.pump());
  expect(world.features.deliveries.get(messageId)).toMatchObject({ state: "failed", attempts: 0 });
  expect(typedInto(world, builder)).toBe("");
});
