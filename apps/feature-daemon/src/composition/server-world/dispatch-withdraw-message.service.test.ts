import { expect, test } from "bun:test";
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
    [{ state: "actuating" }, "being typed or handed over right now"],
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
