import { describe, expect, test } from "bun:test";
import type { DaemonRunId } from "#features/daemon/daemon-run.repository.ts";
import type { EpisodeRepository, TerminalStamp } from "#features/seats/episode.repository.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createDaemonRunRepositorySqlite } from "./daemon-run.sqlite.ts";
import { createEpisodeRepositorySqlite } from "./episode.sqlite.ts";
import { createJournalRepositorySqlite } from "./journal.sqlite.ts";
import { SEATD_MIGRATIONS } from "./migrations.ts";
import { mintJournalSeq } from "./row-values.policy.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

/** File-backed coverage: WAL needs a file, and so does surviving a restart. Each test owns its file. */
const ADAPTER_TEMPORARY_ROOT = "/tmp/sqlite-adapter";

/** Two readings of the wall clock, in ms, the earlier one first. The runs and journals here are stamped with them. */
const EARLIER_NOW = 1000;
const LATER_NOW = 2000;
const DAEMON_PID = 4242;
/** The journal's first record has seq 1, so reading since 0 reads every record. */
const BEFORE_THE_FIRST_LINE = mintJournalSeq(0);
/** A claim window's id is 16 random bytes as hex, so 32 characters. */
const WINDOW_ID_LENGTH = 32;
const WINDOW_ID = "0".repeat(WINDOW_ID_LENGTH);
const WINDOW_OPENED_AT = 1500;
const WINDOW_CLOSED_AT = 3000;
const CLAIM_SEQ = 7;
const CLAIM_AT = 2000;
const WINDOW_RECEIPT = '{"accepted":[]}';
const TRUNCATION: TerminalStamp = {
  reason: "faultTruncated",
  at: 9001,
  exit: undefined,
  cause: "the previous run never ended gracefully",
};

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`seat name in test setup is not canonical: ${raw}`);
  }
  return parsed.value;
}

function freshDatabasePath(): string {
  Bun.spawnSync(["mkdir", "-p", ADAPTER_TEMPORARY_ROOT]);
  return `${ADAPTER_TEMPORARY_ROOT}/seatd-${crypto.randomUUID()}.db`;
}

function removeDatabase(path: string): void {
  Bun.spawnSync(["rm", "-f", path, `${path}-wal`, `${path}-shm`]);
}

function withDatabaseFile(run: (path: string) => void): void {
  const path = freshDatabasePath();
  try {
    run(path);
  } finally {
    removeDatabase(path);
  }
}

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
    seat: seatNamed("eli-1"),
    label: "episode-1",
    provider: "/usr/bin/claude",
    pid: 111,
    scope: undefined,
    startedAt: EARLIER_NOW,
    labels: {},
  });
  episodes.open({
    seat: seatNamed("eli-2"),
    label: undefined,
    provider: "/usr/bin/claude",
    pid: 222,
    scope: undefined,
    startedAt: WINDOW_OPENED_AT,
    labels: {},
  });
  return { run, firstEpisode };
}

function stampEveryOpenEpisode(episodes: EpisodeRepository): void {
  for (const open of episodes.listOpen()) {
    episodes.stampTerminal(open.id, TRUNCATION);
  }
}

describe("the SQLite database file, opening", () => {
  test("opening applies every migration and records its version", () => {
    withDatabaseFile((path) => {
      using seatd = openSeatdDatabase({ path });
      const version = seatd.database
        .query<{ version: number }, []>("SELECT user_version AS version FROM pragma_user_version")
        .get();
      expect(version?.version).toBe(SEATD_MIGRATIONS.length);
      using reopened = openSeatdDatabase({ path });
      const kept = reopened.database
        .query<{ version: number }, []>("SELECT user_version AS version FROM pragma_user_version")
        .get();
      expect(kept?.version).toBe(SEATD_MIGRATIONS.length);
    });
  });

  test("disposing twice closes the database once and does not throw", () => {
    withDatabaseFile((path) => {
      using seatd = openSeatdDatabase({ path });
      seatd[Symbol.dispose]();
      expect(() => seatd[Symbol.dispose]()).not.toThrow();
    });
  });

  test("a file database runs in WAL mode", () => {
    withDatabaseFile((path) => {
      using seatd = openSeatdDatabase({ path });
      const mode = seatd.database
        .query<{ mode: string }, []>("SELECT journal_mode AS mode FROM pragma_journal_mode")
        .get();
      expect(mode?.mode.toLowerCase()).toBe("wal");
    });
  });
});

describe("the SQLite database file, a restart", () => {
  test("open episodes survive a restart and stamp fault_truncated in one transaction", () => {
    withDatabaseFile((path) => {
      const { run, firstEpisode } = runThatLeavesEpisodesOpen(path);
      using second = openSeatdDatabase({ path });
      const runs = createDaemonRunRepositorySqlite({ database: second.database });
      // The previous run never ended gracefully, so every open episode is truncated, in one
      // transaction, before this run's row goes in (08-repositories-and-storage.md, "Recovery").
      expect(runs.previous()).toEqual({
        id: run,
        pid: DAEMON_PID,
        bootId: undefined,
        startedAt: EARLIER_NOW,
        endedGracefullyAt: undefined,
        userManagerStopAt: undefined,
      });
      const episodes = createEpisodeRepositorySqlite({ database: second.database, daemonRun: () => run });
      expect(episodes.listOpen()).toHaveLength(2);
      second.database.transaction(() => stampEveryOpenEpisode(episodes))();
      expect(episodes.listOpen()).toHaveLength(0);
      expect(episodes.get(firstEpisode)?.terminal).toEqual(TRUNCATION);
    });
  });

  test("every repository shares one file", () => {
    withDatabaseFile((path) => {
      using seatd = openSeatdDatabase({ path });
      const runs = createDaemonRunRepositorySqlite({ database: seatd.database });
      const daemonRun = runs.start(EARLIER_NOW, DAEMON_PID);
      const episodes = createEpisodeRepositorySqlite({
        database: seatd.database,
        daemonRun: () => daemonRun,
      });
      const episode = episodes.open({
        seat: seatNamed("eli-1"),
        label: "episode-1",
        provider: "/usr/bin/claude",
        pid: 111,
        scope: undefined,
        startedAt: EARLIER_NOW,
        labels: { episodeLabel: "episode-1", "policyLineage.seed": "42" },
      });
      const journal = createJournalRepositorySqlite({ database: seatd.database, now: () => LATER_NOW });
      journal.append({ kind: "episode_labels_stamped", seat: undefined, episode, body: {} });
      expect(episodes.get(episode)?.labels["policyLineage.seed"]).toBe("42");
      expect(
        journal.since(BEFORE_THE_FIRST_LINE, 10).map((entry) => [entry.kind, entry.episode, entry.at]),
      ).toEqual([["episode_labels_stamped", episode, LATER_NOW]]);
    });
  });
});

describe("the SQLite database file, a run that never closed it", () => {
  test("the journal outlives a run that never closed the file, and the next run's lines continue its seq", () => {
    // A crashed daemon never closes its database, so the first connection stays open, its WAL never
    // checkpointed, while the next run opens the same file. Each kind here has a writer: access mints,
    // seats stamp, and the server's attribution records a write.
    withDatabaseFile((path) => {
      using crashed = openSeatdDatabase({ path });
      const before = createJournalRepositorySqlite({ database: crashed.database, now: () => EARLIER_NOW });
      const seat = seatNamed("eli-1");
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

describe("the SQLite database file, claim rows", () => {
  test("the claim rows a build with claims wrote stay in the file, untouched by every later open", () => {
    // Migration 1 made the claim tables, and a shipped migration is never edited, so they stay with
    // whatever a daemon that ran claims left in them (17-evaluation-layer.md section 6.5).
    withDatabaseFile((path) => {
      writeClaimRows(path);
      using reopened = openSeatdDatabase({ path });
      expect(
        reopened.database
          .query<Record<string, string | number | null>, []>(
            "SELECT window_id AS windowId, opened_at AS openedAt, closed_at AS closedAt, receipt FROM claim_windows",
          )
          .all(),
      ).toEqual([
        {
          windowId: WINDOW_ID,
          openedAt: WINDOW_OPENED_AT,
          closedAt: WINDOW_CLOSED_AT,
          receipt: WINDOW_RECEIPT,
        },
      ]);
      expect(
        reopened.database
          .query<Record<string, string | number | null>, []>(
            "SELECT seq, window_id AS windowId, ordinal, at, done, correct, blocked FROM claims",
          )
          .all(),
      ).toEqual([
        { seq: CLAIM_SEQ, windowId: WINDOW_ID, ordinal: 0, at: CLAIM_AT, done: 1, correct: null, blocked: 0 },
      ]);
    });
  });
});

/** What a daemon that ran claims left in the file: an episode, a closed claim window and one claim. */
function writeClaimRows(path: string): void {
  using seatd = openSeatdDatabase({ path });
  const runs = createDaemonRunRepositorySqlite({ database: seatd.database });
  const daemonRun = runs.start(EARLIER_NOW, DAEMON_PID);
  const episodes = createEpisodeRepositorySqlite({
    database: seatd.database,
    daemonRun: () => daemonRun,
  });
  const episode = episodes.open({
    seat: seatNamed("eli-1"),
    label: "ep-old",
    provider: "/usr/bin/claude",
    pid: 111,
    scope: undefined,
    startedAt: EARLIER_NOW,
    labels: { episodeLabel: "ep-old" },
  });
  seatd.database.run(
    "INSERT INTO claim_windows (window_id, episode_id, opened_at, closed_at, receipt) VALUES (?, ?, ?, ?, ?)",
    [WINDOW_ID, episode, WINDOW_OPENED_AT, WINDOW_CLOSED_AT, WINDOW_RECEIPT],
  );
  seatd.database.run(
    "INSERT INTO claims (seq, window_id, ordinal, at, done, correct, blocked) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [CLAIM_SEQ, WINDOW_ID, 0, CLAIM_AT, 1, null, 0],
  );
}
