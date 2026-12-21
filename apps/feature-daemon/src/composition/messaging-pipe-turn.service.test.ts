import { expect, test } from "bun:test";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import { createDeliveryRepositoryMemory } from "#features/messaging/delivery.repository.memory.ts";
import { createMessagingService } from "#features/messaging/messaging.service.ts";
import { createTranscriptEdgeMemory } from "#features/messaging/messaging-edges.memory.ts";
import { createPipeInputs } from "#features/seats/seat-pipe-input.service.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { createSeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { enqueue } from "./_messaging-channel-world.ts";
import { episodeId } from "./_seats-fixtures.ts";
import { submitPipeTurn } from "./pipe-turn-submit.ts";
import { seatName } from "./server-world/_messaging-world.ts";

/*
 * A person's own turn to a Claude Code session Claude Desktop runs, a pipe seat (32-pipe-seats.md): a person's words
 * from the app go to the seat's launcher as the line Desktop itself writes for a message, which the launcher puts in
 * between Desktop's lines, and the session's transcript confirms them as for a typed turn (November 20, 2026).
 */

/** A seat token's length, 32 bytes in hex. */
const TOKEN_DIGITS = 64;
const TOKEN = "c".repeat(TOKEN_DIGITS);
const START_MS = 1000;
/** The session the seat's process runs. */
const SESSION = episodeId(1);
const HIS_WORDS = "Ship it tonight.\n\nThen tell me when it's live";

function rig(): {
  readonly seat: ReturnType<typeof seatName>;
  readonly inputs: ReturnType<typeof createPipeInputs>;
  readonly transcript: ReturnType<typeof createTranscriptEdgeMemory>;
  readonly messaging: ReturnType<typeof createMessagingService>;
} {
  const seat = seatName("desktop-session");
  const clock = createManualClock({ startMs: START_MS });
  const inputs = createPipeInputs({
    clock,
    generation: "turn",
    runningOf: () => ({ token: TOKEN, session: SESSION }),
  });
  const transcript = createTranscriptEdgeMemory();
  const harnessOf = (): HarnessProfile => builtInProfileOf("claude");
  const messaging = createMessagingService({
    clock,
    seatInput: createSeatInputGate(),
    channels: undefined,
    repository: createDeliveryRepositoryMemory(),
    ids: { uuid: (): string => crypto.randomUUID(), token: (): string => "unused" },
    transcripts: transcript,
    maxClaimKeys: 10,
    submit: {
      submit: (
        recipient: SeatName,
        text: string,
        sent?: { readonly session: EpisodeId | undefined },
      ): ReturnType<typeof submitPipeTurn> =>
        submitPipeTurn({ inputs, harnessOf }, recipient, { text, session: sent?.session }),
      sessionOf: (): EpisodeId | undefined => inputs.sessionOf(seat),
      isShellSeat: () => false,
      isPipeSeat: () => true,
      takesPipeTurns: () => true,
    },
  });
  return { seat, inputs, transcript, messaging };
}

test("a verbatim turn reaches a pipe seat as the line its caller writes for a message, and the transcript confirms it", async () => {
  const { seat, inputs, transcript, messaging } = rig();
  const id = enqueue(messaging, { recipient: seat, text: HIS_WORDS, verbatim: true });
  // The seat's launcher is asking, as one that carries input always is.
  const asking = inputs.take(seat, { token: TOKEN, written: undefined });
  const pumping = messaging.pump();
  const taken = await asking;
  if (!taken.ok || taken.value === undefined) {
    throw new Error("the launcher was given no line");
  }
  // Desktop's own line for a message sent while a turn runs, its words in place.
  const desktopLine =
    '{"type":"user","message":{"role":"user","content":""},"parent_tool_use_id":null,"priority":"next"}';
  const expected = JSON.parse(desktopLine);
  expected.message.content = HIS_WORDS;
  expect(JSON.parse(taken.value.line)).toEqual(expected);
  transcript.append(seat, HIS_WORDS);
  void inputs.take(seat, { token: TOKEN, written: taken.value.id }).catch((error: unknown) => {
    reportError(error);
  });
  await pumping;
  await messaging.pump();
  expect(messaging.deliveryStatus(id)?.state).toBe("confirmed");
});

test("a turn refused because the launcher never asked records failureKind launcher-not-asking on the delivery", async () => {
  const { seat, messaging } = rig();
  const id = enqueue(messaging, { recipient: seat, text: HIS_WORDS, verbatim: true });
  await messaging.pump();
  const status = messaging.deliveryStatus(id);
  expect(status?.state).toBe("failed");
  expect(status?.failureKind).toBe("launcher-not-asking");
  expect(status?.failureReason).toContain("has never asked for input");
});
