import { expect, test } from "bun:test";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import { INPUT_WAIT_WINDOW_MS } from "#features/messaging/delivery.policy.ts";
import { createDeliveryRepositoryMemory } from "#features/messaging/delivery.repository.memory.ts";
import { createMessagingService } from "#features/messaging/messaging.service.ts";
import { createTranscriptEdgeMemory } from "#features/messaging/messaging-edges.memory.ts";
import {
  createPipeInputs,
  PIPE_HOLD_MS,
  PIPE_TAKE_WINDOW_MS,
} from "#features/seats/seat-pipe-input.service.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { createSeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { enqueue } from "./_messaging-channel-world.ts";
import { episodeId } from "./_seats-fixtures.ts";
import { launcherWaitOf, submitPipeTurn } from "./pipe-turn-submit.ts";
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

/** What `deliveryStatus` says the message waits for. */
function waitsFor(messaging: ReturnType<typeof createMessagingService>, id: string): string | undefined {
  const row = messaging.deliveryStatus(id);
  if (row === undefined) {
    throw new Error("the outbox lost the message");
  }
  return messaging.waitReasonOf(row);
}

function rig(): {
  readonly clock: ReturnType<typeof createManualClock>;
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
    quiesced: new AbortController().signal,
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
      launcherWait: (recipient: SeatName, session: EpisodeId | undefined) =>
        launcherWaitOf(inputs, recipient, session),
    },
  });
  return { clock, seat, inputs, transcript, messaging };
}

interface HandedLine {
  readonly id: string;
  /** The line's JSON, as the program reads it. */
  readonly message: unknown;
}

/** The line the launcher's ask was answered with. */
async function handed(asking: ReturnType<ReturnType<typeof createPipeInputs>["take"]>): Promise<HandedLine> {
  const taken = await asking;
  if (!taken.ok || taken.value === undefined) {
    throw new Error("the launcher was given no line");
  }
  return { id: taken.value.id, message: JSON.parse(taken.value.line) };
}

/** Desktop's own line for a message sent while a turn runs, with `words` in place. */
function desktopMessage(words: string): unknown {
  return {
    type: "user",
    message: { role: "user", content: words },
    // biome-ignore-start lint/style/useNamingConvention: the program's own key
    parent_tool_use_id: null,
    // biome-ignore-end lint/style/useNamingConvention: the program's own key
    priority: "next",
  };
}

/** The launcher asks, writes each line it is handed in turn, and the transcript shows them: the lines, in order. */
async function takesTurns(
  { seat, inputs, transcript, messaging }: ReturnType<typeof rig>,
  words: readonly string[],
): Promise<unknown[]> {
  const lines: unknown[] = [];
  let asking = inputs.take(seat, { token: TOKEN, written: undefined });
  const pumping = messaging.pump();
  for (const said of words) {
    const { id, message } = await handed(asking);
    lines.push(message);
    transcript.append(seat, said);
    asking = inputs.take(seat, { token: TOKEN, written: id });
  }
  asking.catch(reportError);
  await pumping;
  await messaging.pump();
  return lines;
}

test("a turn waits for a launcher that has yet to ask, goes in once, and its transcript confirms it", async () => {
  const world = rig();
  const { seat, clock, messaging } = world;
  const id = enqueue(messaging, { recipient: seat, text: HIS_WORDS, verbatim: true });
  await messaging.pump();
  clock.advance(INPUT_WAIT_WINDOW_MS - 1);
  await messaging.pump();
  expect(waitsFor(messaging, id)).toBe("launcher-not-asking");
  expect(messaging.deliveryStatus(id)?.state).toBe("queued");

  expect(await takesTurns(world, [HIS_WORDS])).toEqual([desktopMessage(HIS_WORDS)]);
  expect(messaging.deliveryStatus(id)?.state).toBe("confirmed");
  expect(waitsFor(messaging, id)).toBeUndefined();
});

test("a turn to a launcher that never asks fails once the wait is over, and an ask after it is handed nothing", async () => {
  const { seat, clock, inputs, messaging } = rig();
  const id = enqueue(messaging, { recipient: seat, text: HIS_WORDS, verbatim: true });
  await messaging.pump();
  clock.advance(INPUT_WAIT_WINDOW_MS);
  await messaging.pump();
  const status = messaging.deliveryStatus(id);
  expect(status?.state).toBe("failed");
  expect(status?.failureKind).toBe("launcher-not-asking");
  expect(status?.failureReason).toContain("has never asked for input");

  const late = inputs.take(seat, { token: TOKEN, written: undefined });
  await messaging.pump();
  clock.advance(PIPE_HOLD_MS);
  expect(await late).toEqual({ ok: true, value: undefined });
});

test("a turn the launcher hands back while a switch or a clear runs is offered again until it goes in, in order", async () => {
  const world = rig();
  const { seat, clock, inputs, messaging } = world;
  const first = enqueue(messaging, { recipient: seat, text: HIS_WORDS, verbatim: true });
  const second = enqueue(messaging, { recipient: seat, text: "and then rest", verbatim: true });
  const unwrittenReason = "the session is switching models";
  for (let look = 0; look < 2; look += 1) {
    const asking = inputs.take(seat, { token: TOKEN, written: undefined });
    const pumping = messaging.pump();
    const { id: unwritten } = await handed(asking);
    await inputs.take(seat, { token: TOKEN, written: undefined, unwritten, unwrittenReason });
    await pumping;
    expect(messaging.deliveryStatus(first)?.state).toBe("queued");
    expect(waitsFor(messaging, first)).toBe("launcher-busy");
    expect(messaging.deliveryStatus(second)?.state).toBe("queued");
    // However long the switch takes, the turn is not given up.
    clock.advance(INPUT_WAIT_WINDOW_MS);
  }
  expect(await takesTurns(world, [HIS_WORDS, "and then rest"])).toEqual([
    desktopMessage(HIS_WORDS),
    desktopMessage("and then rest"),
  ]);
  expect(messaging.deliveryStatus(first)?.state).toBe("confirmed");
  expect(messaging.deliveryStatus(second)?.state).toBe("confirmed");
});

test("a turn waits while the program is being replaced and while another line is in the launcher's slot", async () => {
  const world = rig();
  const { seat, clock, inputs, messaging } = world;
  const target = { childId: "child-a" };
  const asked = inputs.take(seat, { token: TOKEN, written: undefined, ...target, replacement: 0 });
  inputs.beganReplacing(seat, TOKEN, { replacement: 1 });
  await asked;
  const id = enqueue(messaging, { recipient: seat, text: HIS_WORDS, verbatim: true });
  await messaging.pump();
  expect(waitsFor(messaging, id)).toBe("launcher-busy");
  inputs.clearedReplacing(seat, TOKEN);

  const other = inputs.offer(seat, "{}", { session: SESSION });
  await messaging.pump();
  expect(waitsFor(messaging, id)).toBe("launcher-busy");
  clock.advance(PIPE_TAKE_WINDOW_MS);
  expect(await other).toMatchObject({ kind: "notTaken" });

  expect(await takesTurns(world, [HIS_WORDS])).toEqual([desktopMessage(HIS_WORDS)]);
  expect(messaging.deliveryStatus(id)?.state).toBe("confirmed");
});
