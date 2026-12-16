import { describe, expect, test } from "bun:test";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { JournalRepository, JournalSeq } from "#kernel/journal.repository.ts";
import { type LabelMap, NO_LABELS } from "#kernel/label-map.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { EpisodeRepository, NewEpisode, TerminalStamp } from "./episode.repository.ts";
import type { SeatStorage } from "./seat-storage.port.ts";

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in contract: ${raw}`);
  }
  return parsed.value;
}

const SEAT = seatNamed("builder-a");

function labelsFor(label: string | undefined): LabelMap {
  if (label === undefined) {
    return NO_LABELS;
  }
  return { episodeLabel: label };
}

/** A journal position is a whole number; 0 is the cursor before the first entry. */
function isJournalSeq(value: number): value is JournalSeq {
  return Number.isInteger(value) && value >= 0;
}

function journalSeqOf(value: number): JournalSeq {
  if (!isJournalSeq(value)) {
    throw new Error(`not a journal position: ${value}`);
  }
  return value;
}

function episodeLabeled(label: string | undefined): NewEpisode {
  return {
    seat: SEAT,
    label,
    provider: "/usr/bin/claude",
    pid: 4242,
    scope: undefined,
    startedAt: 1000,
    labels: labelsFor(label),
  };
}

const BEFORE_FIRST_ENTRY = journalSeqOf(0);
const JOURNAL_PAGE = 100;
const KILLED: TerminalStamp = { reason: "killed", at: 2000, exit: undefined, cause: undefined };

/** What the seat service writes when an episode ends: the stamp and its journal line. */
function endEpisode(stores: SeatStores, episode: EpisodeId): void {
  stores.episodes.stampTerminal(episode, KILLED);
  stores.journal.append({ kind: "episode_terminated", seat: SEAT, episode, body: { reason: "killed" } });
}

function journalKinds(stores: SeatStores): readonly string[] {
  return stores.journal.since(BEFORE_FIRST_ENTRY, JOURNAL_PAGE).map((entry) => entry.kind);
}

/** Runs `run` in a transaction and answers what it threw. */
function thrownBy(stores: SeatStores, run: () => void): unknown {
  try {
    stores.storage.transaction(run);
  } catch (thrown) {
    return thrown;
  }
  return undefined;
}

function commitAndRollbackTests(create: () => SeatStores): void {
  test("a run's writes commit with it, and its answer reaches the caller", () => {
    const stores = create();
    const episode = stores.episodes.open(episodeLabeled("tb-1"));
    const answer = stores.storage.transaction(() => {
      endEpisode(stores, episode);
      return "stamped";
    });
    expect(answer).toBe("stamped");
    expect(stores.episodes.get(episode)?.terminal).toEqual(KILLED);
    expect(journalKinds(stores)).toEqual(["episode_terminated"]);
  });

  test("a run that throws undoes every write it made, and the throw reaches the caller", () => {
    const stores = create();
    const episode = stores.episodes.open(episodeLabeled("tb-1"));
    const failure = new Error("the disk is full");
    const thrown = thrownBy(stores, () => {
      endEpisode(stores, episode);
      stores.episodes.open(episodeLabeled("tb-2"));
      throw failure;
    });
    expect(thrown).toBe(failure);
    expect(stores.episodes.get(episode)?.terminal).toBeUndefined();
    expect(stores.episodes.listOpen().map((open) => open.id)).toEqual([episode]);
    expect(stores.episodes.hasLabel("tb-2")).toBe(false);
    expect(journalKinds(stores)).toEqual([]);
  });
}

function recoveryAndNestingTests(create: () => SeatStores): void {
  test("an episode a failed run left open can be stamped by the next run", () => {
    const stores = create();
    const episode = stores.episodes.open(episodeLabeled("tb-1"));
    thrownBy(stores, () => {
      endEpisode(stores, episode);
      throw new Error("the disk is full");
    });
    stores.storage.transaction(() => endEpisode(stores, episode));
    expect(stores.episodes.get(episode)?.terminal).toEqual(KILLED);
    expect(stores.episodes.hasLabel("tb-1")).toBe(false);
    expect(journalKinds(stores)).toEqual(["episode_terminated"]);
  });

  test("a nested run that throws undoes only its own writes", () => {
    const stores = create();
    const episode = stores.episodes.open(episodeLabeled(undefined));
    stores.storage.transaction(() => {
      endEpisode(stores, episode);
      const inner = thrownBy(stores, () => {
        stores.journal.append({
          kind: "seatd_daemon_started",
          seat: undefined,
          episode: undefined,
          body: {},
        });
        throw new Error("inner");
      });
      expect(inner).toBeInstanceOf(Error);
    });
    expect(stores.episodes.get(episode)?.terminal).toEqual(KILLED);
    expect(journalKinds(stores)).toEqual(["episode_terminated"]);
  });
}

function openTransactionTests(create: () => SeatStores): void {
  test("says a transaction is open inside a run, nested or not, and none once it ends, thrown or not", () => {
    const stores = create();
    const seen: boolean[] = [stores.storage.isInTransaction()];
    stores.storage.transaction(() => {
      seen.push(stores.storage.isInTransaction());
      thrownBy(stores, () => {
        seen.push(stores.storage.isInTransaction());
        throw new Error("inner");
      });
      seen.push(stores.storage.isInTransaction());
    });
    thrownBy(stores, () => {
      throw new Error("outer");
    });
    seen.push(stores.storage.isInTransaction());
    expect(seen).toEqual([false, true, true, true, false]);
  });
}

/** The stores the seat service writes, and the one transaction they share. */
export interface SeatStores {
  readonly storage: SeatStorage;
  readonly episodes: EpisodeRepository;
  readonly journal: JournalRepository;
}

/**
 * The behavior every `SeatStorage` must show over the stores it shares a transaction with
 * (seat-storage.port.ts). `create` builds the storage and those stores fresh for each test.
 */
export function runSeatStorageContract(name: string, create: () => SeatStores): void {
  describe(`${name} satisfies the seat storage contract`, () => {
    commitAndRollbackTests(create);
    recoveryAndNestingTests(create);
    openTransactionTests(create);
  });
}
