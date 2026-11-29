import { describe, expect, test } from "bun:test";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { createJournalRepositoryMemory } from "#kernel/journal.repository.memory.ts";
import type {
  JournalEntry,
  JournalRepository,
  JournalSeq,
  StoredJournalEntry,
} from "#kernel/journal.repository.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { AttributionRequest } from "./attribution.port.ts";
import { createServerAttribution } from "./attribution.service.ts";

const EPISODE_ROW = 7;
const OTHER_EPISODE_ROW = 8;
const FIRST_WRITE_BYTES = 14;
const WRITE_BYTES = 3;
const LAST_WRITE_BYTES = 9;
const COALESCED_WRITE_BYTES = 5;
const LIVE_PRINCIPALS = 2000;
const DISTINCT_WRITES = 3;
const RECORDS_AFTER_REWRITE = 3;

interface Outage {
  isDown: boolean;
}

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in test: ${raw}`);
  }
  return parsed.value;
}

/** An episode's row id is a whole number from 1, as the database's rowid is. */
function isEpisodeId(value: number): value is EpisodeId {
  return Number.isInteger(value) && value >= 1;
}

function episodeIdOf(value: number): EpisodeId {
  if (!isEpisodeId(value)) {
    throw new Error(`${value} is not an episode id`);
  }
  return value;
}

const seat = seatNamed("builder-a");
const episode = episodeIdOf(EPISODE_ROW);
const otherEpisode = episodeIdOf(OTHER_EPISODE_ROW);

function requestOf(
  principalMintId: string,
  byteCount: number,
  episodeId: EpisodeId = episode,
): AttributionRequest {
  return { seat, episode: episodeId, principalMintId, byteCount };
}

describe("server attribution: coalescing", () => {
  test("one attach_write per principal and episode, with the first write's byte count", () => {
    const journal = createJournalRepositoryMemory({ now: () => 0 });
    const attribution = createServerAttribution({ journal });
    attribution.recordAttachWrite(requestOf("mint-one", FIRST_WRITE_BYTES));
    attribution.recordAttachWrite(requestOf("mint-one", WRITE_BYTES));
    attribution.recordAttachWrite(requestOf("mint-one", LAST_WRITE_BYTES));
    const entries = journal.all();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.kind).toBe("attach_write");
    expect(entries[0]?.seat).toBe(seat);
    expect(entries[0]?.episode).toBe(episode);
    expect(entries[0]?.body).toEqual({ principalMintId: "mint-one", byteCount: FIRST_WRITE_BYTES });
  });

  test("a second mint and a second episode each get their own record", () => {
    const journal = createJournalRepositoryMemory({ now: () => 0 });
    const attribution = createServerAttribution({ journal });
    attribution.recordAttachWrite(requestOf("mint-one", 1));
    attribution.recordAttachWrite(requestOf("mint-two", 1));
    attribution.recordAttachWrite(requestOf("mint-one", 1, otherEpisode));
    expect(journal.all()).toHaveLength(DISTINCT_WRITES);
  });

  test("coalescing holds for every live principal, however many are writing", () => {
    const journal = createJournalRepositoryMemory({ now: () => 0 });
    const attribution = createServerAttribution({ journal });
    for (let index = 0; index < LIVE_PRINCIPALS; index += 1) {
      attribution.recordAttachWrite(requestOf(`mint-${index}`, 1));
    }
    expect(journal.all()).toHaveLength(LIVE_PRINCIPALS);
    // The first principal is still live: its next write is coalesced, never journaled twice.
    attribution.recordAttachWrite(requestOf("mint-0", COALESCED_WRITE_BYTES));
    attribution.recordAttachWrite(requestOf(`mint-${LIVE_PRINCIPALS - 1}`, COALESCED_WRITE_BYTES));
    expect(journal.all()).toHaveLength(LIVE_PRINCIPALS);
  });
});

describe("server attribution: failures and release", () => {
  test("a journal failure throws, appends nothing, and the retry still journals", () => {
    const inner = createJournalRepositoryMemory({ now: () => 0 });
    const outage: Outage = { isDown: true };
    const journal: JournalRepository = {
      append: (entry: JournalEntry): JournalSeq => {
        if (outage.isDown) {
          throw new Error("journal unavailable");
        }
        return inner.append(entry);
      },
      since: (seq: JournalSeq, limit: number): readonly StoredJournalEntry[] => inner.since(seq, limit),
    };
    const attribution = createServerAttribution({ journal });
    expect(() => attribution.recordAttachWrite(requestOf("mint-one", WRITE_BYTES))).toThrow();
    expect(inner.all()).toHaveLength(0);
    outage.isDown = false;
    attribution.recordAttachWrite(requestOf("mint-one", WRITE_BYTES));
    expect(inner.all()).toHaveLength(1);
  });

  test("a released principal is forgotten, and other principals keep their markers", () => {
    const journal = createJournalRepositoryMemory({ now: () => 0 });
    const attribution = createServerAttribution({ journal });
    attribution.recordAttachWrite(requestOf("mint-one", 1));
    attribution.recordAttachWrite(requestOf("mint-two", 1));
    attribution.releaseAttachPrincipal({ seat, mintId: "mint-one" });
    attribution.recordAttachWrite(requestOf("mint-two", 1));
    expect(journal.all()).toHaveLength(2);
    // The marker is gone: were that principal to write again, which its spent token rules out,
    // the write would be journaled afresh.
    attribution.recordAttachWrite(requestOf("mint-one", 1));
    expect(journal.all()).toHaveLength(RECORDS_AFTER_REWRITE);
  });

  test("a principal's markers cover every episode it wrote to until its release", () => {
    const journal = createJournalRepositoryMemory({ now: () => 0 });
    const attribution = createServerAttribution({ journal });
    attribution.recordAttachWrite(requestOf("mint-one", 1, episode));
    attribution.recordAttachWrite(requestOf("mint-one", 1, otherEpisode));
    attribution.recordAttachWrite(requestOf("mint-one", 1, episode));
    attribution.recordAttachWrite(requestOf("mint-one", 1, otherEpisode));
    expect(journal.all().map((entry) => entry.episode)).toEqual([episode, otherEpisode]);
  });
});
