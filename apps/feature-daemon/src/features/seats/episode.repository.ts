import type { ProcessStart } from "@seatd/host/process-start";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { LabelMap } from "#kernel/label-map.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatKind } from "#kernel/seat-classification.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { EpisodeEnd, SeatExit } from "./seat.types.ts";

/** An episode opened when its seat's process started (`episodes` in 08-repositories-and-storage.md). */
export interface NewEpisode {
  readonly seat: SeatName;
  /** On a pipe adoption, the first episode of this continuous session. Not affected by leader changes. */
  readonly pipeOrigin?: EpisodeId;
  /** Unique among open episodes; undefined for an operational seat. */
  readonly label: string | undefined;
  /** The resolved executable. */
  readonly provider: string;
  readonly pid: number;
  /** The start the host gave that process, which no later one given its pid shares; absent where it was never read. */
  readonly leaderStart?: ProcessStart | undefined;
  readonly scope: ScopeName | undefined;
  /** Wall time in ms. */
  readonly startedAt: number;
  /** The opaque labels the spawn stamped it with, `{}` when it gave none (17-evaluation-layer.md section 1.4). */
  readonly labels: LabelMap;
  /** Optional classification (`"interactive"` default or `"worker"`). */
  readonly kind?: SeatKind | undefined;
  /** Marks a short-lived automated seat (`false` default). */
  readonly isEphemeral?: boolean | undefined;
  /** Bounded key/value metadata tags (`{}` default). */
  readonly tags?: Readonly<Record<string, string>> | undefined;
}

/** How an episode ended. */
export interface TerminalStamp {
  readonly reason: EpisodeEnd;
  /** Wall time in ms. */
  readonly at: number;
  /** The process's exit, or undefined when it was not observed. */
  readonly exit: SeatExit | undefined;
  /** Why a truncation or launch failure was stamped, journaled beside it. */
  readonly cause: string | undefined;
}

export interface OpenEpisode {
  readonly id: EpisodeId;
  readonly seat: SeatName;
  readonly label: string | undefined;
  readonly startedAt: number;
}

export interface StoredEpisode extends NewEpisode {
  readonly id: EpisodeId;
  /** The winning stamp, or undefined while the episode is open. */
  readonly terminal: TerminalStamp | undefined;
}

/** Episodes and their terminal stamps. Synchronous, like every repository. */
export interface EpisodeRepository {
  /** Throws when the label is already taken; check `hasLabel` first. */
  open(episode: NewEpisode): EpisodeId;
  /** First stamp wins. Returns false when the episode was already terminal. */
  stampTerminal(id: EpisodeId, stamp: TerminalStamp): boolean;
  listOpen(): readonly OpenEpisode[];
  /** Every seat's open episodes in full, oldest first: what a read of every seat needs, in one read of the store. */
  listOpenEpisodes(): readonly StoredEpisode[];
  /** The seat's open episodes, oldest first: what one seat's reads need, without reading every seat's. */
  openOf(seat: SeatName): readonly StoredEpisode[];
  /** Whether an open episode holds this label. A label is free again once its episode is stamped. */
  hasLabel(label: string): boolean;
  get(id: EpisodeId): StoredEpisode | undefined;
  /** The latest episode, even if stamped during daemon recovery. */
  latestOf(seat: SeatName): (StoredEpisode & { readonly bootId?: string | undefined }) | undefined;
  /** The last episode opened by re-registering this pipe, even after another launch took its name. */
  latestAdoptionOf(origin: EpisodeId): StoredEpisode | undefined;
  /** The last episode opened under this label, whatever its seat has been called since. */
  latestLabeled(label: string): StoredEpisode | undefined;
  /** The newest generation's end, or undefined when it is open or no generation exists. */
  latestEndOf(seat: SeatName): EpisodeEnd | undefined;
  /**
   * When the seat's process of this pid and scope began, as the store dates it: the earliest start of the seat's
   * episodes since it last ran another process, all of them this one's, its launch's first and then each a restart of
   * the daemon opened when the process's caller registered it again (32-pipe-seats.md section 4). Undefined when the
   * seat's newest episode is another process's, or the seat has none.
   */
  processStartOf(
    seat: SeatName,
    process: { readonly pid: number; readonly scope: ScopeName | undefined },
  ): number | undefined;
  /**
   * The seats whose newest episode was stamped `daemonShutdown` at or after `at`, each once, in the order
   * their episodes opened: the seats a graceful drain since then stopped, and nothing has started since
   * (15-fleet-commands.md section 2.5).
   */
  listShutDownSince(at: number): readonly SeatName[];
  /**
   * The seats whose newest episode ended at or after `at` by anything but a kill or a failed spawn, each once,
   * in the order their episodes opened: the seats a stop of the user manager's, begun at `at`, ended, whatever
   * ended them first (15-fleet-commands.md section 2.5).
   */
  listEndedSince(at: number): readonly SeatName[];
  /**
   * Newest interrupted episodes on a changed kernel boot: open, drained, truncated, or ended since `at`
   * by SIGHUP/SIGTERM. Kills, failed starts and completed commands stay stopped.
   */
  listRebootableSince(at: number): readonly SeatName[];
  /**
   * The seat the episode is recorded under becomes `seat`: a seat renamed while its process ran ends under the name
   * it is called by, so its next start, a resume after a drain or a reboot among them, finds it there
   * (33-session-names.md section 5).
   */
  renameSeat(id: EpisodeId, seat: SeatName): void;
  /**
   * The process the episode is recorded under becomes the program now running under its seat: the caller of a pipe seat
   * replaced it (32-pipe-seats.md section 2.1). When the episode started stays, so the session it dates does not move.
   */
  replaceProcess(id: EpisodeId, process: Pick<NewEpisode, "pid" | "leaderStart">): void;
}
