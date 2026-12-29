import { createMemoryLogger, type MemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import type { AttachAck, ResponseFrame } from "@seatd/protocol/messages.types";
import type { DaemonServer } from "#features/daemon/daemon-server.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createServer, parseSocketPath } from "#server/daemon-server.service.ts";
import { createMemoryListener, type MemoryListener } from "#server/socket-listener.memory.ts";
import {
  attachAckOf,
  errorOf,
  leadingResponse,
  onlyEvent,
  onlyResponse,
  outputChunk,
  Peer,
  settled,
  untilUnread,
  utf8,
} from "./_connection-peer.ts";
import {
  createMemoryFeatures,
  type MemoryFeatures,
  type MemoryFeaturesOptions,
} from "./feature-ports.memory.ts";

/*
 * The server over the real feature services, as a test drives it: the memory world's seat, screen
 * and submit services sharing one manual clock, a server listening on the memory socket, and the
 * peers and seats a test opens on it. Like `_connection-peer.ts`, nothing here asserts.
 */

const decoder = new TextDecoder();

/** A viewport size, in columns and rows. */
export interface GridSize {
  readonly cols: number;
  readonly rows: number;
}

/** The size a seat's terminal and a viewport start at. */
export const DEFAULT_GRID: GridSize = { cols: 80, rows: 24 };

/** How long a connection may sit with no traffic before the server destroys it: five minutes. */
export const IDLE_LEASE_MS = 300_000;
/** A clock turn that leaves a connection a moment short of the end of its idle lease. */
export const NEARLY_IDLE_MS = 299_000;
/** A clock turn that takes a connection that was nearly idle past the end of its lease. */
export const LEASE_OVERRUN_MS = 2000;

export type SeatProcess = MemoryFeatures["launcher"]["processes"][number];

export interface World {
  readonly features: MemoryFeatures;
  readonly clock: ManualClock;
  readonly listener: MemoryListener;
  readonly server: DaemonServer;
  /** The server's own log. */
  readonly logger: MemoryLogger;
}

export function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in test: ${raw}`);
  }
  return parsed.value;
}

/** The server over the real feature services, sharing their clock, listening on the memory socket. */
export async function startedWorld(options?: Omit<MemoryFeaturesOptions, "clock">): Promise<World> {
  const clock = createManualClock();
  const features = createMemoryFeatures({ ...options, clock });
  const listener = createMemoryListener();
  const logger = createMemoryLogger();
  const server = createServer({ listener, features: features.ports, clock, logger });
  const socketPath = parseSocketPath("/tmp/seatd-connection-test.sock");
  if (!socketPath.ok) {
    throw new Error("bad socket path in test");
  }
  const bound = await server.listen(socketPath.value);
  if (!bound.ok) {
    throw new Error(`listen refused: ${bound.error.reason}`);
  }
  return { features, clock, listener, server, logger };
}

/** A seat brought up through the real seat service, and the process standing for its PTY. */
export async function liveSeat(
  world: World,
  raw: string,
  options?: { readonly episodeLabel?: string; readonly labels?: Readonly<Record<string, string>> },
): Promise<{
  readonly seat: SeatName;
  readonly process: SeatProcess;
  readonly token: string;
  readonly episode: EpisodeId | undefined;
}> {
  const { spawned, process } = await world.features.spawnSeat(raw, options);
  return { seat: spawned.seat, process, token: spawned.token, episode: spawned.episode };
}

/** The seat prints `text`, and the screen's flush runs. */
export async function printed(process: SeatProcess, text: string): Promise<void> {
  process.emit(utf8(text));
  await settled();
}

/** What a caller typed into the seat's terminal, the screen's own replies left out. */
export function typedInto(process: SeatProcess): string {
  const replies = new Set(process.replies);
  return process.written
    .filter((chunk) => !replies.has(chunk))
    .map((chunk) => decoder.decode(chunk))
    .join("");
}

/** The grid the seat's screen is modelled at now. */
export function canonicalOf(world: World, seat: SeatName): GridSize {
  const size = world.features.screens.sizeOf(seat);
  if (size === undefined) {
    throw new Error(`${seat} has no screen`);
  }
  return size;
}

/** The open episode the seat runs now. */
export function openEpisodeOf(world: World, seat: SeatName): EpisodeId | undefined {
  return world.features.episodes
    .listOpen()
    .filter((episode) => episode.seat === seat)
    .at(-1)?.id;
}

/** The seat's episodes that ended, in the order the journal recorded their ends. */
export function endedEpisodes(world: World, seat: SeatName): readonly EpisodeId[] {
  const ended: EpisodeId[] = [];
  for (const entry of world.features.journal.all()) {
    if (entry.kind === "episode_terminated" && entry.seat === seat && entry.episode !== undefined) {
      ended.push(entry.episode);
    }
  }
  return ended;
}

/** A peer that sent `token` and read the reply that let it in. */
export async function tokenPeer(world: World, token: string): Promise<Peer> {
  const peer = new Peer(world.listener.openConnection());
  peer.token(token);
  await untilUnread(peer, 1);
  peer.messages();
  return peer;
}

/** A peer that sent `token`, and the one reply the daemon gave it. */
export async function peerOnToken(
  world: World,
  token: string,
): Promise<{ readonly peer: Peer; readonly reply: ResponseFrame }> {
  const peer = new Peer(world.listener.openConnection());
  peer.token(token);
  await untilUnread(peer, 1);
  return { peer, reply: onlyResponse(peer.messages()) };
}

/** Opens a connection on `token`, and reads the code it was refused with. */
export async function refusalOf(world: World, token: string): Promise<string> {
  const { reply } = await peerOnToken(world, token);
  return errorOf(reply).error;
}

export function hostPeer(world: World): Promise<Peer> {
  return tokenPeer(world, world.features.hostToken());
}

/** A single-use attach token for `seat`, minted as the host mints one: the one kind of token a verb is closed to. */
export function attachTokenFor(world: { readonly features: MemoryFeatures }, seat: SeatName): string {
  const minted = world.features.access.mintAttachToken({
    requester: { kind: "host" },
    seat,
    isSeatLive: true,
    isQuiesced: false,
  });
  if (!minted.ok) {
    throw new Error(`the mint for ${seat} was refused: ${minted.error.kind}`);
  }
  return minted.value.token;
}

/** A host peer that attached raw and consumed its initial ack, replay and input-mode checkpoint. */
export async function attachedPeer(world: World, seat: SeatName): Promise<Peer> {
  const peer = await hostPeer(world);
  peer.verb("attach", { seat });
  await untilUnread(peer, 1);
  const ack = attachAckOf(leadingResponse(peer.messages(), "the raw attach ack"));
  if (ack.seat !== seat) {
    throw new Error(`the attach ack names ${ack.seat}, not ${seat}`);
  }
  return peer;
}

/** A viewport attach, read through its ack and its first paint. */
export async function viewportPeer(
  world: World,
  seat: SeatName,
  options?: { readonly viewport?: GridSize; readonly shouldRestoreInputModes?: boolean },
): Promise<{ readonly peer: Peer; readonly ack: AttachAck; readonly paint: string }> {
  const viewport = options?.viewport ?? DEFAULT_GRID;
  const peer = await hostPeer(world);
  peer.verb("attach", {
    seat,
    viewport: { cols: viewport.cols, rows: viewport.rows },
    inputModes: options?.shouldRestoreInputModes === true,
  });
  await untilUnread(peer, 2);
  await settled();
  const messages = peer.messages();
  if (messages.length !== 2) {
    throw new Error(`the viewport attach drew ${messages.length} frames, not an ack and one paint`);
  }
  const ack = attachAckOf(leadingResponse(messages, "the viewport ack"));
  const paint = outputChunk(onlyEvent(messages, 1));
  if (paint === undefined) {
    throw new Error("the snapshot carries no paint");
  }
  return { peer, ack, paint };
}
