import { describe, expect, test } from "bun:test";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import { createSeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { deliveryFor } from "./_delivery-contract-fixtures.ts";
import { unwatchedInput } from "./_unwatched-input.ts";
import { createDeliveryRepositoryMemory } from "./delivery.repository.memory.ts";
import { pumpConfirmation } from "./messaging-confirmation.service.ts";
import type { MessagingState } from "./messaging-state.service.ts";
import { createClaimStore } from "./messaging-state.service.ts";
import type { TranscriptPort } from "./transcript.port.ts";

const CONFIRM_AT = 2000;
const TARGET_TRANSCRIPT_BYTES = 100;

function transcriptFor(lookups: Array<string | undefined>): TranscriptPort {
  const targetPath = "/transcripts/wrapped-peer-session.jsonl";
  return {
    keepsTranscript: (): boolean => true,
    locate: (_seat: SeatName, sessionId?: string): ReturnType<TranscriptPort["locate"]> => {
      lookups.push(sessionId);
      if (sessionId === "wrapped-peer-session") {
        return { path: targetPath };
      }
      return { path: "/transcripts/leader-session.jsonl" };
    },
    size: (path: string): number | undefined => {
      if (path === targetPath) {
        return TARGET_TRANSCRIPT_BYTES;
      }
    },
    countMatches: (path: string, options: Parameters<TranscriptPort["countMatches"]>[1]): 0 | 1 => {
      if (path === targetPath && options.nativeMessageId === "message-1") {
        return 1;
      }
      return 0;
    },
    normalize: (text: string): string => text,
  };
}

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
    const clock = createManualClock(CONFIRM_AT);
    const state: MessagingState = {
      pasteConfirmWindowMs: 180_000,
      modalHoldWindowMs: 20_000,
      inputWaitWindowMs: 60_000,
      draftWaitWindowMs: 20_000,
      repository,
      clock,
      submit: {
        submit: () => Promise.reject(new Error("native confirmation never submits terminal input")),
        isShellSeat: () => false,
        isModalHeld: () => false,
        isPaused: () => false,
      },
      channels: undefined,
      transcripts: transcriptFor(lookups),
      seatInput: createSeatInputGate(),
      claims: createClaimStore(repository, 10),
      baselinePaths: new Map(),
      waits: new Map(),
      wake: undefined,
      blocked: new Map(),
      observations: new Map(),
      watchInput: unwatchedInput,
    };

    expect(pumpConfirmation(state)).toEqual([]);
    expect(lookups).toEqual(["wrapped-peer-session"]);
    expect(repository.get("message-1")?.state).toBe("confirmed");
    // Two writes without evidence, at different instants, share the recipient's next observation.
    state.wake = (seat: SeatName): void => {
      pumpConfirmation(state, seat);
    };
    for (const id of ["pending-a", "pending-b"]) {
      repository.insert({ ...delivery, messageId: id, actuatedAt: clock.now() });
      expect(pumpConfirmation(state)).toEqual([]);
      clock.advance(1);
    }
    expect(clock.pendingTimers).toBe(1);
    clock.advance(state.pasteConfirmWindowMs + 1);
    expect(repository.get("pending-a")?.state).toBe("unverifiable");
    expect(repository.get("pending-b")?.state).toBe("unverifiable");
    expect(clock.pendingTimers).toBe(0);
  });
});
