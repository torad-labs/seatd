import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import type { SeatResult } from "@seatd/protocol/verb-seat-result";
import { awaitSeatGone } from "./_awaits.ts";
import type { FleetDaemon, FleetWorld } from "./_fleet.ts";
import { drive, lastSpecOf, unwrap } from "./_harness.ts";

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

export { declareAndStart, OTHER, resultOf, SEAT, seatClientOf, seatEnvOf, stopSeat };
