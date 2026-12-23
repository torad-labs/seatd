import { describe, expect, test } from "bun:test";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { createJournalRepositoryMemory } from "#kernel/journal.repository.memory.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { AttributionRequest } from "./attribution.port.ts";
import { createServerAttribution } from "./attribution.service.ts";

const EPISODE_ROW = 7;
const OTHER_EPISODE_ROW = 8;
const COALESCED_WRITE_BYTES = 5;
const LIVE_PRINCIPALS = 2000;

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

test("releasing a principal forgets all its episode markers and no other principal's", () => {
  const journal = createJournalRepositoryMemory({ now: () => 0 });
  const attribution = createServerAttribution({ journal });
  const first = requestOf("mint-one", 1);
  const next = requestOf("mint-one", 1, otherEpisode);
  const other = requestOf("mint-two", 1);
  attribution.recordAttachWrite(first);
  attribution.recordAttachWrite(next);
  attribution.recordAttachWrite(first);
  attribution.recordAttachWrite(next);
  expect(journal.all().map((entry) => entry.episode)).toEqual([episode, otherEpisode]);

  attribution.recordAttachWrite(other);
  attribution.releaseAttachPrincipal({ seat, mintId: "mint-one" });
  attribution.recordAttachWrite(other);
  expect(journal.all().map((entry) => entry.body.principalMintId)).toEqual([
    "mint-one",
    "mint-one",
    "mint-two",
  ]);

  // A released mint is spent in production; reuse it here to observe both markers being cleared.
  attribution.recordAttachWrite(first);
  attribution.recordAttachWrite(next);
  expect(journal.all().map((entry) => entry.episode)).toEqual([
    episode,
    otherEpisode,
    episode,
    episode,
    otherEpisode,
  ]);
});
