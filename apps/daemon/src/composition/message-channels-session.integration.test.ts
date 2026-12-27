import { expect, test } from "bun:test";
import { writeHeldChannelStore } from "#adapters/sqlite/_schema-26-store.ts";
import { createDeliveryRepositorySqlite } from "#adapters/sqlite/delivery.sqlite.ts";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { seatNamed, withAsyncHome } from "#adapters/transcripts/_transcript-locator-fixtures.ts";
import { holdRollouts } from "#adapters/transcripts/_transcript-rollouts.ts";
import { createDeliveryRepositoryMemory } from "#features/messaging/delivery.repository.memory.ts";
import type { DeliveryRepository } from "#features/messaging/delivery.repository.ts";
import { createMessagingService, type MessagingService } from "#features/messaging/messaging.service.ts";
import { createTranscriptEdgeMemory } from "#features/messaging/messaging-edges.memory.ts";
import { PIPE_HOLD_MS } from "#features/seats/seat-pipe-input.service.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { createSeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  type BridgeScene,
  buildBridgeScene,
  COLD_START_ADVANCE_MS,
  SEAT_TOKEN,
  SESSION,
} from "./_message-channel-bridge-scene.ts";
import { enqueue } from "./_messaging-channel-world.ts";

/*
 * A daemon message to a `seatd-pipe` bridge seat goes over the pipe input to the session its row was sent to
 * (32-pipe-seats.md): messaging, the message channels and the pipe inputs are the daemon's own, and the session
 * record and the launcher's asks are the test's. A row an earlier seatd held for the inbox carries its session across
 * the upgrade that gave rows one.
 */

const SEAT = seatNamed("acp-desktop");
/** When the held row was sent and held, by the earlier daemon's clock, long before this daemon's cold start ends. */
const STARTED_AT_MS = 1000;
const SENT_AT_MS = 2000;
const HELD_AT_MS = 3000;

/** The daemon's messaging over the scene's channels and pipe inputs, for a seat that is a pipe seat. */
function messagingOver(scene: BridgeScene, repository: DeliveryRepository): MessagingService {
  return createMessagingService({
    clock: scene.clock,
    seatInput: createSeatInputGate(),
    channels: scene.channels,
    repository,
    ids: { uuid: (): string => crypto.randomUUID(), token: (): string => "unused" },
    transcripts: createTranscriptEdgeMemory(),
    maxClaimKeys: 10,
    submit: {
      submit: (): Promise<never> =>
        Promise.reject(new Error("a channel message never types into the terminal")),
      sessionOf: (seat: SeatName): EpisodeId | undefined => scene.pipeInputs.sessionOf(seat),
      isShellSeat: (): boolean => false,
      isPipeSeat: (seat: SeatName): boolean => seat === scene.seat,
      isModalHeld: (): boolean => false,
    },
  });
}

/** One pump while the seat's launcher asks: it writes the line it is handed and says so. Answers that line. */
async function pumpedWithLauncher(
  scene: BridgeScene,
  messaging: MessagingService,
): Promise<string | undefined> {
  const asking = scene.pipeInputs.take(scene.seat, { token: SEAT_TOKEN, written: undefined });
  const pumping = messaging.pump();
  const first = await Promise.race([asking, pumping.then(() => undefined)]);
  let line: string | undefined;
  if (first?.ok === true && first.value !== undefined) {
    ({ line } = first.value);
    const said = scene.pipeInputs.take(scene.seat, { token: SEAT_TOKEN, written: first.value.id });
    said.catch((error: unknown) => {
      reportError(error);
    });
  }
  await pumping;
  scene.clock.advance(PIPE_HOLD_MS);
  await asking;
  return line;
}

/** The bridge seat as `run` finds it, its process and session record in place and the daemon past its cold start. */
async function withBridgeSeat(run: (scene: BridgeScene, home: string) => Promise<void>): Promise<void> {
  await withAsyncHome(async (home) => {
    await using bridge = await holdRollouts([]);
    const scene = buildBridgeScene({
      home,
      seat: SEAT,
      process: bridge.process,
      record: { sessionId: "sess-acp-session", bridge: "seatd-pipe" },
    });
    scene.clock.advance(COLD_START_ADVANCE_MS);
    await run(scene, home);
  });
}

test("a daemon message to a bridge pipe seat reaches the session it was sent to, over the pipe input", async () => {
  await withBridgeSeat(async (scene) => {
    const repository = createDeliveryRepositoryMemory();
    const messaging = messagingOver(scene, repository);
    const id = enqueue(messaging, { recipient: scene.seat, text: "hello over the bridge" });
    expect(repository.get(id)).toMatchObject({ delivery: "channel", recipientSession: SESSION });
    const line = await pumpedWithLauncher(scene, messaging);
    expect(messaging.deliveryStatus(id)).toMatchObject({ state: "actuated", failureReason: undefined });
    expect(line).toContain("hello over the bridge");
  });
});

test("a channel message an earlier seatd held reaches its session once this build upgrades the store", async () => {
  await withBridgeSeat(async (scene, home) => {
    const path = `${home}/seatd.db`;
    writeHeldChannelStore(path, {
      messageId: "held-before-the-upgrade",
      seat: SEAT,
      text: "research: held before the upgrade",
      episode: SESSION,
      startedAt: STARTED_AT_MS,
      enqueuedAt: SENT_AT_MS,
      heldAt: HELD_AT_MS,
    });
    using db = openSeatdDatabase({ path });
    const repository = createDeliveryRepositorySqlite({ database: db.database });
    const messaging = messagingOver(scene, repository);
    const line = await pumpedWithLauncher(scene, messaging);
    const status = messaging.deliveryStatus("held-before-the-upgrade");
    expect(status).toMatchObject({ state: "actuated", failureReason: undefined });
    expect(line).toContain("held before the upgrade");
  });
});
