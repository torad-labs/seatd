import type { FleetTask } from "@seatd/protocol/fleet";
import type { EpisodeRepository, StoredEpisode } from "#features/seats/episode.repository.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { formatSeatId, parseSeatId } from "#kernel/seat-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { FeatureServices } from "#server/feature-ports.port.ts";
import { isClaimed } from "./task.machine.ts";

interface Evidence {
  readonly features: Pick<FeatureServices, "seats">;
  readonly episodes: Pick<EpisodeRepository, "get" | "latestAdoptionOf">;
  readonly openAtStart: ReadonlySet<EpisodeId>;
}

interface Owner {
  readonly seat: SeatName;
  readonly id: string;
}

function live(seats: FeatureServices["seats"], ref: string): Owner | undefined {
  const name = parseSeatName(ref);
  if (!name.ok) {
    return undefined;
  }
  const seat = seats.seatOf(name.value);
  const run = seats.liveRun(seat);
  if (run === undefined) {
    return undefined;
  }
  return { seat, id: formatSeatId(run) };
}

// A registration links the adopted pipe to its first episode before a model switch can
// change its pid. Another launch under the same name has no part in that history.
function workerEpisode(deps: Evidence, task: FleetTask): StoredEpisode | undefined {
  const episode = parseSeatId(task.seatId);
  if (episode === undefined) {
    return undefined;
  }
  const first = deps.episodes.get(episode);
  if (first?.terminal?.reason === "faultTruncated" && first.terminal.exit === undefined) {
    return deps.episodes.latestAdoptionOf(first.pipeOrigin ?? first.id) ?? first;
  }
  return first;
}

function liveOwner(deps: Evidence, worker: StoredEpisode): Owner | undefined {
  const { seat, id } = worker;
  if (deps.features.seats.liveRun(seat) === id) {
    return { seat, id: formatSeatId(id) };
  }
}

function ownerOf(deps: Evidence, task: FleetTask): Owner | undefined {
  const worker = workerEpisode(deps, task);
  return worker && liveOwner(deps, worker);
}

function missingWorker(deps: Evidence, last: StoredEpisode): NonNullable<FleetTask["recovery"]> {
  const { seats } = deps.features;
  if (seats.liveRun(seats.seatOf(last.seat)) !== undefined) {
    return "replaced";
  }
  // A stop request, a shutdown stamp or an absent roster row is not an observed exit.
  const exit = last.terminal?.exit ?? seats.exitedFacts?.(formatSeatId(last.id))?.exit;
  if (exit?.code !== undefined || exit?.signal !== undefined) {
    return "exited";
  }
  if (last.terminal?.reason === "faultTruncated" || last.terminal?.reason === "daemonShutdown") {
    return "interrupted";
  }
  return "unavailable";
}

// Project only onto replies. The ledger and the outbox retain the original episode.
function currentOwner(deps: Evidence, task: FleetTask): FleetTask {
  const worker = workerEpisode(deps, task);
  const active = isClaimed(task.state);
  if (worker === undefined) {
    return { ...task, ...(active && { recovery: "unavailable" as const }) };
  }
  const current = liveOwner(deps, worker);
  if (current === undefined) {
    if (!active) {
      return task;
    }
    return { ...task, recovery: missingWorker(deps, worker) };
  }
  const seat = deps.features.seats.nameOf(current.seat);
  if (current.id !== task.seatId) {
    return {
      ...task,
      seat,
      seatId: current.id,
      deliverySeatId: task.seatId,
      ...(active && { recovery: "reconnected" as const }),
    };
  }
  const survived = active && deps.openAtStart.has(worker.id);
  return { ...task, seat, ...(survived && { recovery: "survived" as const }) };
}

export { currentOwner, type Evidence, live, ownerOf };
