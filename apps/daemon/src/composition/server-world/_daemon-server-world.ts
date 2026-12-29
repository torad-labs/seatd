import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { DaemonBuilds } from "@seatd/protocol/verb-builds";
import type { DaemonServer } from "#features/daemon/daemon-server.port.ts";
import { createServer } from "#server/daemon-server.service.ts";
import { createMemoryListener, type MemoryListener } from "#server/socket-listener.memory.ts";
import { Peer, untilUnread } from "./_connection-peer.ts";
import { createMemoryFeatures, type MemoryFeatures } from "./feature-ports.memory.ts";

export const SOCKET_PATH = "/tmp/seatd-daemon-test.sock";

export function arrayOf(value: JsonValue): readonly JsonValue[] {
  if (!Array.isArray(value)) {
    throw new Error("expected an array on the wire");
  }
  return value;
}

export function stringOf(value: JsonValue | undefined): string {
  if (typeof value !== "string") {
    throw new Error("expected a string on the wire");
  }
  return value;
}

export interface World {
  readonly features: MemoryFeatures;
  readonly clock: ManualClock;
  readonly listener: MemoryListener;
  readonly server: DaemonServer;
}

/**
 * The real daemon over memory features, booted to ready over the server: it takes the socket and publishes the host
 * token. `builds` answers `options.builds`, else a source daemon with no holder.
 */
export async function startedWorld(
  options: { readonly builds?: DaemonBuilds; readonly maxSeats?: number } = {},
): Promise<World> {
  const clock = createManualClock();
  const features = createMemoryFeatures({ clock, socketPath: SOCKET_PATH, ...options });
  const listener = createMemoryListener();
  const server = createServer({ listener, features: features.ports, clock, logger: createMemoryLogger() });
  await features.runDaemon(server);
  return { features, clock, listener, server };
}

export async function connected(world: World, token: string): Promise<Peer> {
  const peer = new Peer(world.listener.openConnection());
  peer.token(token);
  await untilUnread(peer, 1);
  return peer;
}

export async function hostPeer(world: World): Promise<Peer> {
  return await connected(world, world.features.hostToken());
}
