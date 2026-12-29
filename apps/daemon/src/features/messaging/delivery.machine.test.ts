import { describe, expect, test } from "bun:test";
import { transitionDelivery } from "./delivery.machine.ts";
import type { DeliveryEvent, DeliveryState } from "./delivery.types.ts";

const queued: DeliveryState = { kind: "queued" };
const actuating: DeliveryState = { kind: "actuating" };
const actuated: DeliveryState = { kind: "actuated" };
const confirmed: DeliveryState = { kind: "confirmed" };
const unverifiable: DeliveryState = { kind: "unverifiable" };
const failed: DeliveryState = { kind: "failed", reason: "seat gone" };

interface Row {
  readonly name: string;
  readonly from: DeliveryState;
  readonly event: DeliveryEvent;
  readonly to: DeliveryState;
}

const rows: readonly Row[] = [
  {
    name: "actuating ambiguous native write -> unverifiable without retry",
    from: actuating,
    event: { kind: "actuationUncertain" },
    to: unverifiable,
  },
  {
    name: "unverifiable late native receipt -> confirmed without another actuation",
    from: unverifiable,
    event: { kind: "lateNativeTranscriptMatch" },
    to: confirmed,
  },
  {
    name: "queued actuationStarted -> actuating",
    from: queued,
    event: { kind: "actuationStarted" },
    to: { kind: "actuating" },
  },
  {
    name: "actuating actuationOk -> actuated",
    from: actuating,
    event: { kind: "actuationOk" },
    to: { kind: "actuated" },
  },
  {
    name: "actuating actuationRefused -> failed with reason",
    from: actuating,
    event: { kind: "actuationRefused", reason: "shell seat: submit types and executes" },
    to: { kind: "failed", reason: "shell seat: submit types and executes" },
  },
  {
    name: "actuating actuationDeferred -> queued, since nothing was sent",
    from: actuating,
    event: { kind: "actuationDeferred" },
    to: queued,
  },
  {
    name: "actuated actuationDeferred is rejected: a message that was sent never goes back",
    from: actuated,
    event: { kind: "actuationDeferred" },
    to: actuated,
  },
  {
    name: "actuated tooShort, its submit seen -> confirmed",
    from: actuated,
    event: { kind: "tooShort", isSubmitSeen: true },
    to: { kind: "confirmed" },
  },
  {
    name: "actuated tooShort, its submit not seen -> unverifiable",
    from: actuated,
    event: { kind: "tooShort", isSubmitSeen: false },
    to: { kind: "unverifiable" },
  },
  {
    name: "actuated providerNotConfirmable -> unverifiable",
    from: actuated,
    event: { kind: "providerNotConfirmable" },
    to: { kind: "unverifiable" },
  },
  {
    name: "actuated transcriptMatch -> confirmed",
    from: actuated,
    event: { kind: "transcriptMatch" },
    to: { kind: "confirmed" },
  },
  {
    name: "actuated confirmExpired -> unverifiable",
    from: actuated,
    event: { kind: "confirmExpired" },
    to: { kind: "unverifiable" },
  },
  {
    name: "any non-terminal seatGone from queued -> failed",
    from: queued,
    event: { kind: "seatGone" },
    to: { kind: "failed", reason: "seat gone" },
  },
  {
    name: "any non-terminal seatGone from actuating -> failed",
    from: actuating,
    event: { kind: "seatGone" },
    to: { kind: "failed", reason: "seat gone" },
  },
  {
    name: "any non-terminal seatGone from actuated -> failed",
    from: actuated,
    event: { kind: "seatGone" },
    to: { kind: "failed", reason: "seat gone" },
  },
  {
    name: "queued tooShort is rejected",
    from: queued,
    event: { kind: "tooShort", isSubmitSeen: true },
    to: queued,
  },
  {
    name: "actuating transcriptMatch is rejected",
    from: actuating,
    event: { kind: "transcriptMatch" },
    to: actuating,
  },
  {
    name: "confirmed any event is rejected",
    from: confirmed,
    event: { kind: "seatGone" },
    to: confirmed,
  },
  {
    name: "unverifiable seatGone is rejected",
    from: unverifiable,
    event: { kind: "seatGone" },
    to: unverifiable,
  },
  {
    name: "failed any event is rejected",
    from: failed,
    event: { kind: "actuationStarted" },
    to: failed,
  },
  {
    name: "queued actuationOk is rejected",
    from: queued,
    event: { kind: "actuationOk" },
    to: queued,
  },
  {
    name: "actuated actuationStarted is rejected",
    from: actuated,
    event: { kind: "actuationStarted" },
    to: actuated,
  },
];

describe("delivery machine", () => {
  for (const row of rows) {
    test(`${row.name}`, () => {
      expect(transitionDelivery(row.from, row.event)).toEqual(row.to);
    });
  }
});
