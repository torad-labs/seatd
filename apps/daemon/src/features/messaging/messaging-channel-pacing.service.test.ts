import { describe, expect, test } from "bun:test";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import { createSeatInputGate } from "#kernel/seat-input-gate.ts";
import { deliveryFor } from "./_delivery-contract-fixtures.ts";
import { unwatchedInput } from "./_unwatched-input.ts";
import { createDeliveryRepositoryMemory } from "./delivery.repository.memory.ts";
import type { ChannelMessage, MessageChannelOutcome, PreparedMessage } from "./message-channel.port.ts";
import { prepareChannel } from "./messaging-channel.service.ts";
import { createTranscriptEdgeMemory } from "./messaging-edges.memory.ts";
import type { MessagingState } from "./messaging-state.service.ts";
import { createClaimStore } from "./messaging-state.service.ts";

const PREPARE_AT = 6000;

interface PreparedPacing {
  readonly outstanding: number;
  readonly receipt: { readonly text: string; readonly at: number } | undefined;
}

function channelState(
  repository: ReturnType<typeof createDeliveryRepositoryMemory>,
  received: { current: PreparedPacing | undefined },
): MessagingState {
  return {
    pasteConfirmWindowMs: 180_000,
    modalHoldWindowMs: 20_000,
    inputWaitWindowMs: 60_000,
    draftWaitWindowMs: 20_000,
    repository,
    clock: createManualClock(PREPARE_AT),
    submit: {
      submit: () => Promise.reject(new Error("channel preparation never submits terminal input")),
      isShellSeat: () => false,
      isModalHeld: () => false,
      isPaused: () => false,
    },
    channels: {
      prepare: (
        _message: ChannelMessage,
        outstanding: number,
        receipt?: { readonly text: string; readonly at: number },
      ): PreparedMessage => {
        received.current = { outstanding, receipt };
        return {
          kind: "ready",
          target: { sessionId: "selected-peer-session" },
          send: (): Promise<MessageChannelOutcome> => Promise.resolve({ kind: "sent" }),
        };
      },
    },
    transcripts: createTranscriptEdgeMemory(),
    seatInput: createSeatInputGate(),
    claims: createClaimStore(repository, 10),
    baselinePaths: new Map(),
    waits: new Map(),
    wake: undefined,
    blocked: new Map(),
    observations: new Map(),
    watchInput: unwatchedInput,
  };
}

describe("native channel preparation", () => {
  test("paces from the latest confirmed receipt instead of all prior rows' enqueue order", () => {
    const repository = createDeliveryRepositoryMemory();
    repository.insert({
      ...deliveryFor("message-enqueued-last", "builder-a", { state: "confirmed", enqueuedAt: 3000 }),
      delivery: "channel",
      text: "host: earlier receipt",
      updatedAt: 4000,
    });
    repository.insert({
      ...deliveryFor("message-late-receipt", "builder-a", { state: "confirmed", enqueuedAt: 1000 }),
      delivery: "channel",
      text: "host: latest receipt",
      updatedAt: 5000,
    });
    repository.insert({
      ...deliveryFor("message-outstanding", "builder-a", { state: "actuated", enqueuedAt: 4000 }),
      delivery: "channel",
    });

    const received: { current: PreparedPacing | undefined } = { current: undefined };
    const state = channelState(repository, received);

    prepareChannel(state, {
      ...deliveryFor("message-next", "builder-a"),
      delivery: "channel",
    });

    expect(received.current).toEqual({
      outstanding: 1,
      receipt: { text: "host: latest receipt", at: 5000 },
    });
  });
});
