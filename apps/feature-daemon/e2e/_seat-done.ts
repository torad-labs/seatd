import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { expect } from "@seatd/host/_seated-tests";
import type { SeatResult } from "@seatd/protocol/verb-seat-result";
import { awaitDelivery, awaitSeatGone } from "./_awaits.ts";
import {
  ACTUATED_OR_TERMINAL,
  appendTo,
  DELIVERY_SCRIPT,
  type FleetDaemon,
  type FleetWorld,
  TERMINAL_STATES,
  userTurn,
} from "./_fleet.ts";
import { claudeTranscriptPath, drive, lastSpecOf, pinnedSessionOf, scriptOf, unwrap } from "./_harness.ts";

/**
 * Shared steps of the seat-done scenarios: a seat declared and started, its own identity as its process was given
 * it, a connection made with its own token, and one run's answer read by the host.
 */

const SEAT = "builder-a";
const OTHER = "reviewer-b";

/** The identity variables a seat's process is started with: the credential `seatd done` reads. */
const IDENTITY_KEYS = ["SEATD_SEAT", "SEATD_SEAT_TOKEN", "TORAD_SEAT", "TORAD_SEAT_TOKEN"];

/** Declares a claude seat in the folder and starts it; answers its seat token. */
async function declareAndStart(
  daemon: FleetDaemon,
  input: { seat: string; workDir: string },
): Promise<string> {
  unwrap(await daemon.host.declare({ seat: input.seat, provider: "claude", workDir: input.workDir }));
  return unwrap(await daemon.host.start({ seat: input.seat })).token;
}

/** The seat's own identity variables, from the environment its latest process was started with. */
function seatEnvOf(daemon: FleetDaemon, seat: string): [string, string][] {
  const { env } = lastSpecOf(daemon.recording, seat);
  return IDENTITY_KEYS.flatMap((key): [string, string][] => {
    const value = env[key];
    if (value === undefined) {
      return [];
    }
    return [[key, value]];
  });
}

/** A connection made with a seat's own token, closed after the test. */
async function seatClientOf(
  world: FleetWorld,
  input: { daemon: FleetDaemon; token: string },
): Promise<SeatdClient> {
  const client = unwrap(
    await createSeatdClient({ socketPath: input.daemon.root.config.socketPath, token: input.token }),
  );
  world.onCleanup(() => {
    client.close();
  });
  return client;
}

/** One run's answer, as the host reads it. */
async function resultOf(
  daemon: FleetDaemon,
  request: { seat: string; episode?: string | undefined },
): Promise<SeatResult> {
  return unwrap(await daemon.host.result(request));
}

/** Stops the seat as its owner would, and waits until it is gone. */
async function stopSeat(daemon: FleetDaemon, seat: string): Promise<void> {
  unwrap(await drive(daemon.root, daemon.host.stop(seat)));
  await awaitSeatGone(daemon, seat, { what: `${seat} stopped` });
}

/** The stamped text the delivery script echoes, which the transcript records to confirm the message. */
const DELIVERED_TEXT = "host: hello builder";

/** A seat whose messages are confirmed from its pinned session's transcript, and its seat token. */
async function startConfirmingSeat(
  world: FleetWorld,
): Promise<{ daemon: FleetDaemon; transcript: string; token: string }> {
  const scene = await world.newScene();
  const daemon = await world.boot(scene.home, {
    scriptFor: scriptOf(DELIVERY_SCRIPT),
    transcriptHomeDir: scene.transcriptHome,
    storage: "sqlite-file",
  });
  const token = await declareAndStart(daemon, { seat: SEAT, workDir: scene.workDir });
  const sessionId = pinnedSessionOf(lastSpecOf(daemon.recording, SEAT));
  const transcript = claudeTranscriptPath({
    transcriptHome: scene.transcriptHome,
    workDir: scene.workDir,
    sessionId,
  });
  await Bun.write(transcript, userTurn("an earlier note"));
  return { daemon, transcript, token };
}

/**
 * Sends the work to the seat, and confirms it as the harness does, by recording the turn in its transcript. Answers
 * the message's id.
 */
async function deliverWork(
  daemon: FleetDaemon,
  input: { workId: string; transcript: string; idempotencyKey?: string },
): Promise<string> {
  const sent = unwrap(
    await daemon.host.sendMessage({
      seat: SEAT,
      text: "hello builder",
      workId: input.workId,
      ...(input.idempotencyKey !== undefined && { idempotencyKey: input.idempotencyKey }),
    }),
  );
  await awaitDelivery(daemon, sent.messageId, { states: ACTUATED_OR_TERMINAL });
  await appendTo(input.transcript, userTurn(DELIVERED_TEXT));
  const settled = await awaitDelivery(daemon, sent.messageId, { states: TERMINAL_STATES });
  expect(settled.state).toBe("confirmed");
  return sent.messageId;
}

export {
  declareAndStart,
  deliverWork,
  OTHER,
  resultOf,
  SEAT,
  seatClientOf,
  seatEnvOf,
  startConfirmingSeat,
  stopSeat,
};
