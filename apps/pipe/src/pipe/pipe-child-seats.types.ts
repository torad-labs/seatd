import type { Result } from "@seatd/protocol/protocol-result";
import type { ObservedExit } from "@seatd/protocol/verb-kill-episode";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import type { TrackedChildSeat } from "./pipe-child-seats.policy.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";

interface ChildSeatClient {
  listSeats(): Promise<readonly SeatRow[] | undefined>;
  /** Ok once the daemon delivered the Stop, with the exit it saw when it answered, if it saw one. */
  killEpisode(episodeId: string): Promise<Result<ObservedExit | undefined, string>>;
}

interface ChildSeatSource {
  readonly parentSeat: string;
  readonly isDone: boolean;
  client(): ChildSeatClient | undefined;
}

/** What the launcher's asks for lines tell the watcher of the daemon's news of child seats. */
interface ChildSeatNews {
  /** The launcher's asks carry the daemon's news of child seats now, or no longer do. */
  hearsNews(isHearing: boolean): void;
  /** The daemon told of a change to a seat the program started. */
  onNews(): void;
}

interface ChildSeatWatcher extends ChildSeatNews {
  tryInterceptControl(line: string): boolean;
  pollOnce(): Promise<void>;
  stop(): void;
}

interface WatcherState {
  readonly parentRequester: string;
  readonly parentSeat: string;
  readonly source: ChildSeatSource;
  readonly stdout: StdoutRelay;
  readonly active: Map<string, TrackedChildSeat>;
  /** Tasks with a Stop whose answer is awaited, by how many: their row leaving says nothing until it comes. */
  readonly stopsInFlight: Map<string, number>;
  /** Tasks whose exit a Stop's answer told, until the roster stops listing them as running. */
  readonly endedByAnswer: Set<string>;
  readonly onError: ((line: string) => void) | undefined;
  uuid(): string;
  isStopped: boolean;
  isPolling: boolean;
  /** A read was asked for while one ran, so one more follows it. */
  hasPendingPoll: boolean;
  /** The launcher's asks carry the daemon's news of child seats. */
  isHearingNews: boolean;
  /** The last read ran to the end and no news came since. */
  isCaughtUp: boolean;
}

export type { ChildSeatClient, ChildSeatNews, ChildSeatSource, ChildSeatWatcher, WatcherState };
