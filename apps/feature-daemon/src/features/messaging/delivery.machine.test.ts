import { describe, expect, test } from "bun:test";
import { transitionDelivery } from "./delivery.machine.ts";
import type { DeliveryEffect, DeliveryEvent, DeliveryState } from "./delivery.types.ts";

const queued: DeliveryState = { kind: "queued" };
const actuating: DeliveryState = { kind: "actuating" };
const actuated: DeliveryState = { kind: "actuated" };
const confirmed: DeliveryState = { kind: "confirmed" };
const unverifiable: DeliveryState = { kind: "unverifiable" };
const failed: DeliveryState = { kind: "failed", reason: "seat gone" };

function rejectedState(state: DeliveryState, event: DeliveryEvent): readonly DeliveryEffect[] {
  return [{ kind: "rejected", event: event.kind, state: state.kind }];
}

interface Row {
  readonly name: string;
  readonly from: DeliveryState;
  readonly event: DeliveryEvent;
  readonly to: DeliveryState;
  readonly effects: readonly DeliveryEffect[];
}

const rows: readonly Row[] = [
  {
    name: "actuating ambiguous native write -> unverifiable without retry",
    from: actuating,
    event: { kind: "actuationUncertain" },
    to: unverifiable,
    effects: [],
  },
  {
    name: "unverifiable late native receipt -> confirmed without another actuation",
    from: unverifiable,
    event: { kind: "lateNativeTranscriptMatch" },
    to: confirmed,
    effects: [],
  },
  {
    name: "queued actuationStarted -> actuating",
    from: queued,
    event: { kind: "actuationStarted" },
    to: { kind: "actuating" },
    effects: [],
  },
  {
    name: "actuating actuationOk -> actuated",
    from: actuating,
    event: { kind: "actuationOk" },
    to: { kind: "actuated" },
    effects: [],
  },
  {
    name: "actuating actuationRefused -> failed with reason",
    from: actuating,
    event: { kind: "actuationRefused", reason: "shell seat: submit types and executes" },
    to: { kind: "failed", reason: "shell seat: submit types and executes" },
    effects: [],
  },
  {
    name: "actuating actuationDeferred -> queued, since nothing was sent",
    from: actuating,
    event: { kind: "actuationDeferred" },
    to: queued,
    effects: [],
  },
  {
    name: "actuated actuationDeferred is rejected: a message that was sent never goes back",
    from: actuated,
    event: { kind: "actuationDeferred" },
    to: actuated,
    effects: rejectedState(actuated, { kind: "actuationDeferred" }),
  },
  {
    name: "actuated tooShort, its submit seen -> confirmed",
    from: actuated,
    event: { kind: "tooShort", isSubmitSeen: true },
    to: { kind: "confirmed" },
    effects: [],
  },
  {
    name: "actuated tooShort, its submit not seen -> unverifiable",
    from: actuated,
    event: { kind: "tooShort", isSubmitSeen: false },
    to: { kind: "unverifiable" },
    effects: [],
  },
  {
    name: "actuated providerNotConfirmable -> unverifiable",
    from: actuated,
    event: { kind: "providerNotConfirmable" },
    to: { kind: "unverifiable" },
    effects: [],
  },
  {
    name: "actuated transcriptMatch -> confirmed",
    from: actuated,
    event: { kind: "transcriptMatch" },
    to: { kind: "confirmed" },
    effects: [],
  },
  {
    name: "actuated confirmExpired -> unverifiable",
    from: actuated,
    event: { kind: "confirmExpired" },
    to: { kind: "unverifiable" },
    effects: [],
  },
  {
    name: "any non-terminal seatGone from queued -> failed",
    from: queued,
    event: { kind: "seatGone" },
    to: { kind: "failed", reason: "seat gone" },
    effects: [],
  },
  {
    name: "any non-terminal seatGone from actuating -> failed",
    from: actuating,
    event: { kind: "seatGone" },
    to: { kind: "failed", reason: "seat gone" },
    effects: [],
  },
  {
    name: "any non-terminal seatGone from actuated -> failed",
    from: actuated,
    event: { kind: "seatGone" },
    to: { kind: "failed", reason: "seat gone" },
    effects: [],
  },
  {
    name: "queued tooShort is rejected",
    from: queued,
    event: { kind: "tooShort", isSubmitSeen: true },
    to: queued,
    effects: rejectedState(queued, { kind: "tooShort", isSubmitSeen: true }),
  },
  {
    name: "actuating transcriptMatch is rejected",
    from: actuating,
    event: { kind: "transcriptMatch" },
    to: actuating,
    effects: rejectedState(actuating, { kind: "transcriptMatch" }),
  },
  {
    name: "confirmed any event is rejected",
    from: confirmed,
    event: { kind: "seatGone" },
    to: confirmed,
    effects: rejectedState(confirmed, { kind: "seatGone" }),
  },
  {
    name: "unverifiable seatGone is rejected",
    from: unverifiable,
    event: { kind: "seatGone" },
    to: unverifiable,
    effects: rejectedState(unverifiable, { kind: "seatGone" }),
  },
  {
    name: "failed any event is rejected",
    from: failed,
    event: { kind: "actuationStarted" },
    to: failed,
    effects: rejectedState(failed, { kind: "actuationStarted" }),
  },
  {
    name: "queued actuationOk is rejected",
    from: queued,
    event: { kind: "actuationOk" },
    to: queued,
    effects: rejectedState(queued, { kind: "actuationOk" }),
  },
  {
    name: "actuated actuationStarted is rejected",
    from: actuated,
    event: { kind: "actuationStarted" },
    to: actuated,
    effects: rejectedState(actuated, { kind: "actuationStarted" }),
  },
];

describe("delivery machine", () => {
  for (const row of rows) {
    test(`${row.name}`, () => {
      expect(transitionDelivery(row.from, row.event)).toEqual({ state: row.to, effects: row.effects });
    });
  }
});
