import { describe, expect, test } from "bun:test";
import type { DaemonRunId } from "#features/daemon/daemon-run.repository.ts";
import type { EpisodeRepository, TerminalStamp } from "#features/seats/episode.repository.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { withOwnDatabase } from "./_own-database-file.ts";
import { createDaemonRunRepositorySqlite } from "./daemon-run.sqlite.ts";
import { createEpisodeRepositorySqlite } from "./episode.sqlite.ts";
import { createJournalRepositorySqlite } from "./journal.sqlite.ts";
import { mintJournalSeq } from "./row-values.policy.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

/** File-backed coverage: WAL needs a file, and so does surviving a restart. Each test owns its file. */

/** Two readings of the wall clock, in ms, the earlier one first. The runs and journals here are stamped with them. */
const EARLIER_NOW = 1000;
const LATER_NOW = 2000;
const DAEMON_PID = 4242;
/** The journal's first record has seq 1, so reading since 0 reads every record. */
const BEFORE_THE_FIRST_LINE = mintJournalSeq(0);
const TRUNCATION: TerminalStamp = {
  reason: "faultTruncated",
  at: 9001,
  exit: undefined,
  cause: "the previous run never ended gracefully",
};

interface LeftOpen {
  readonly run: DaemonRunId;
  readonly firstEpisode: EpisodeId;
}

/** A daemon run that opens two episodes and never ends them, then closes its database. */
function runThatLeavesEpisodesOpen(path: string): LeftOpen {
  using first = openSeatdDatabase({ path });
  const runs = createDaemonRunRepositorySqlite({ database: first.database });
  const run = runs.start(EARLIER_NOW, DAEMON_PID);
  const episodes = createEpisodeRepositorySqlite({ database: first.database, daemonRun: () => run });
  const firstEpisode = episodes.open({
    seat: seatNamed("lab-1"),
    label: "episode-1",
    provider: "/usr/bin/claude",
    pid: 111,
    scope: undefined,
    startedAt: EARLIER_NOW,
    labels: { episodeLabel: "episode-1", "policyLineage.seed": "42" },
  });
  const journal = createJournalRepositorySqlite({ database: first.database, now: () => LATER_NOW });
  journal.append({ kind: "episode_labels_stamped", seat: undefined, episode: firstEpisode, body: {} });
  episodes.open({
    seat: seatNamed("lab-2"),
    label: undefined,
    provider: "/usr/bin/claude",
    pid: 222,
    scope: undefined,
    startedAt: 1500,
    labels: {},
  });
  return { run, firstEpisode };
}

function stampEveryOpenEpisode(episodes: EpisodeRepository): void {
  for (const open of episodes.listOpenEpisodes()) {
    episodes.stampTerminal(open.id, TRUNCATION);
  }
}

describe("the SQLite database file, a restart", () => {
  test("open episodes survive a restart and stamp fault_truncated in one transaction", () => {
    withOwnDatabase("sqlite-adapter", (path) => {
      const { run, firstEpisode } = runThatLeavesEpisodesOpen(path);
      using second = openSeatdDatabase({ path });
      const runs = createDaemonRunRepositorySqlite({ database: second.database });
      // The previous run never ended gracefully, so every open episode is truncated, in one
      // transaction, before this run's row goes in.
      expect(runs.previous()).toEqual({
        id: run,
        pid: DAEMON_PID,
        bootId: undefined,
        startedAt: EARLIER_NOW,
        endedGracefullyAt: undefined,
        userManagerStopAt: undefined,
      });
      const episodes = createEpisodeRepositorySqlite({ database: second.database, daemonRun: () => run });
      expect(episodes.listOpenEpisodes()).toHaveLength(2);
      expect(episodes.get(firstEpisode)?.labels["policyLineage.seed"]).toBe("42");
      const journal = createJournalRepositorySqlite({ database: second.database, now: () => LATER_NOW });
      expect(
        journal.since(BEFORE_THE_FIRST_LINE, 10).map((entry) => [entry.kind, entry.episode, entry.at]),
      ).toEqual([["episode_labels_stamped", firstEpisode, LATER_NOW]]);
      second.database.transaction(() => stampEveryOpenEpisode(episodes))();
      expect(episodes.listOpenEpisodes()).toHaveLength(0);
      expect(episodes.get(firstEpisode)?.terminal).toEqual(TRUNCATION);
      second[Symbol.dispose]();
      expect(() => second.database.query("SELECT 1").get()).toThrow();
      expect(() => second[Symbol.dispose]()).not.toThrow();
    });
  });
});

describe("the SQLite database file, a run that never closed it", () => {
  test("the journal outlives a run that never closed the file, and the next run's lines continue its seq", () => {
    // A crashed daemon never closes its database, so the first connection stays open, its WAL never
    // checkpointed, while the next run opens the same file. Each kind here has a writer: access mints,
    // seats stamp, and the server's attribution records a write.
    withOwnDatabase("sqlite-adapter", (path) => {
      using crashed = openSeatdDatabase({ path });
      const mode = crashed.database
        .query<{ mode: string }, []>("SELECT journal_mode AS mode FROM pragma_journal_mode")
        .get();
      expect(mode?.mode.toLowerCase()).toBe("wal");
      const before = createJournalRepositorySqlite({ database: crashed.database, now: () => EARLIER_NOW });
      const seat = seatNamed("lab-1");
      const minted = before.append({
        kind: "attach_token_minted",
        seat,
        episode: undefined,
        body: { mintId: "m-1" },
      });
      const ended = before.append({
        kind: "episode_terminated",
        seat,
        episode: undefined,
        body: { reason: "killed" },
      });
      expect(ended).toBeGreaterThan(minted);

      using next = openSeatdDatabase({ path });
      const after = createJournalRepositorySqlite({ database: next.database, now: () => LATER_NOW });
      expect(
        after.since(BEFORE_THE_FIRST_LINE, 10).map((entry) => [entry.seq, entry.kind, entry.at, entry.body]),
      ).toEqual([
        [minted, "attach_token_minted", EARLIER_NOW, { mintId: "m-1" }],
        [ended, "episode_terminated", EARLIER_NOW, { reason: "killed" }],
      ]);
      const written = after.append({ kind: "attach_write", seat, episode: undefined, body: {} });
      expect<number>(written).toBe(ended + 1);
      expect(after.since(ended, 10).map((entry) => [entry.seq, entry.kind, entry.at])).toEqual([
        [written, "attach_write", LATER_NOW],
      ]);
    });
  });
});
