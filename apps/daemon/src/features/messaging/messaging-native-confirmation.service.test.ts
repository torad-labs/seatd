import { describe, expect, test } from "bun:test";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import { createSeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { deliveryFor } from "./_delivery-contract-fixtures.ts";
import { createDeliveryRepositoryMemory } from "./delivery.repository.memory.ts";
import { pumpConfirmation } from "./messaging-confirmation.service.ts";
import type { MessagingState } from "./messaging-state.service.ts";
import { createClaimStore } from "./messaging-state.service.ts";
import type { TranscriptPort } from "./transcript.port.ts";

const CONFIRM_AT = 2000;
const TARGET_TRANSCRIPT_BYTES = 100;

describe("native receipt confirmation", () => {
  test("after restart it confirms against the session selected at native intent, not the seat's generic transcript", () => {
    const repository = createDeliveryRepositoryMemory();
    const delivery = {
      ...deliveryFor("message-1", "builder-a", { state: "actuated" }),
      delivery: "channel" as const,
      nativeSessionId: "wrapped-peer-session",
      actuatedAt: 1000,
    };
    repository.insert(delivery);

    const lookups: Array<string | undefined> = [];
    const targetPath = "/transcripts/wrapped-peer-session.jsonl";
    const state: MessagingState = {
      pasteConfirmWindowMs: 180_000,
      modalHoldWindowMs: 20_000,
      inputWaitWindowMs: 60_000,
      draftWaitWindowMs: 20_000,
      repository,
      clock: createManualClock(CONFIRM_AT),
      submit: {
        submit: () => Promise.reject(new Error("native confirmation never submits terminal input")),
        isShellSeat: () => false,
        isModalHeld: () => false,
        isPaused: () => false,
      },
      channels: undefined,
      transcripts: {
        keepsTranscript: (): boolean => true,
        locate: (_seat: SeatName, sessionId?: string) => {
          lookups.push(sessionId);
          if (sessionId === "wrapped-peer-session") {
            return { path: targetPath };
          }
          return { path: "/transcripts/leader-session.jsonl" };
        },
        size: (path: string) => {
          if (path === targetPath) {
            return TARGET_TRANSCRIPT_BYTES;
          }
        },
        countMatches: (path: string, options: Parameters<TranscriptPort["countMatches"]>[1]) => {
          if (path === targetPath && options.nativeMessageId === "message-1") {
            return 1;
          }
          return 0;
        },
        normalize: (text: string): string => text,
      },
      seatInput: createSeatInputGate(),
      claims: createClaimStore(repository, 10),
      baselinePaths: new Map(),
      waits: new Map(),
      wake: undefined,
      blocked: new Map(),
      watchInput: undefined,
    };

    expect(pumpConfirmation(state)).toEqual([]);
    expect(lookups).toEqual(["wrapped-peer-session"]);
    expect(repository.get("message-1")?.state).toBe("confirmed");
  });
});
