import { describe, expect, test } from "bun:test";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { type LabelMap, NO_LABELS } from "#kernel/label-map.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { EpisodeRepository, NewEpisode, TerminalStamp } from "./episode.repository.ts";
import { foundAgainTests, leaderStartTests, processStartTests } from "./episode-process-start.contract.ts";
import { renameTests } from "./episode-rename.contract.ts";

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in contract: ${raw}`);
  }
  return parsed.value;
}

/** Reads a JSON object of string values; `__proto__` stays an own key, as `JSON.parse` makes it. */
function parseLabels(json: string): LabelMap {
  const parsed: unknown = JSON.parse(json);
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("the labels must be a JSON object");
  }
  const entries: [string, string][] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string") {
      throw new Error(`the label ${key} is not a string`);
    }
    entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

function isEpisodeId(value: number): value is EpisodeId {
  return Number.isInteger(value) && value > 0;
}

function episodeIdOf(value: number): EpisodeId {
  if (!isEpisodeId(value)) {
    throw new Error(`not an episode id: ${value}`);
  }
  return value;
}

function labelsFor(label: string | undefined): LabelMap {
  if (label === undefined) {
    return NO_LABELS;
  }
  return { episodeLabel: label };
}

function episodeFor(raw: string, label: string | undefined): NewEpisode {
  return {
    seat: seatNamed(raw),
    label,
    provider: "/usr/bin/claude",
    pid: 4242,
    scope: undefined,
    startedAt: 1000,
    labels: labelsFor(label),
  };
}

/** What an episode reads back with when it was opened with no classification and nothing has stamped it. */
const UNCLASSIFIED = { kind: "interactive", isEphemeral: false, tags: {}, terminal: undefined } as const;
/** A row id no test opens an episode at. */
const NEVER_OPENED_ROW = 999;
const UNKNOWN_EPISODE = episodeIdOf(NEVER_OPENED_ROW);
const KILLED: TerminalStamp = { reason: "killed", at: 2000, exit: undefined, cause: undefined };
const TRUNCATED: TerminalStamp = {
  reason: "faultTruncated",
  at: 3000,
  exit: { code: undefined, signal: "SIGKILL" },
  cause: "sigkill",
};

function openingTests(create: () => EpisodeRepository): void {
  test("simultaneous episodes keep their own ids, metadata and open state, and are listed in full in id order", () => {
    const repository = create();
    const labels = parseLabels(
      '{"episodeLabel":"ep-1","policyLineage.seed":"7","run":"nightly-12","__proto__":"x"}',
    );
    const labeled = { ...episodeFor("eli-1", "ep-1"), labels };
    const inFull = (): ReturnType<EpisodeRepository["listOpenEpisodes"]> =>
      ["eli-1", "eli-2"]
        .flatMap((seat) => repository.openOf(seatNamed(seat)))
        .toSorted((one, other) => one.id - other.id);
    const first = repository.open(labeled);
    expect(repository.listOpen()).toEqual([
      { id: first, seat: labeled.seat, label: "ep-1", startedAt: 1000 },
    ]);
    expect([repository.get(first)]).toEqual([...repository.openOf(labeled.seat)]);
    const neighbor = repository.open({ ...episodeFor("eli-2", undefined), startedAt: 1001 });
    const second = repository.open({ ...episodeFor("eli-1", undefined), startedAt: 1002 });
    expect(second).not.toBe(first);
    expect(repository.stampTerminal(UNKNOWN_EPISODE, KILLED)).toBe(false);
    expect(repository.get(UNKNOWN_EPISODE)).toBeUndefined();
    expect(repository.listOpen().map(({ id }) => id)).toEqual([first, neighbor, second]);
    expect(repository.openOf(labeled.seat).map(({ id }) => id)).toEqual([first, second]);
    expect(repository.listOpenEpisodes()).toEqual(inFull());
    expect(repository.get(second)?.labels).toEqual({});
    expect(repository.get(first)).toEqual({ ...labeled, ...UNCLASSIFIED, id: first });
    const stored = repository.get(first)?.labels;
    expect(Object.entries(stored ?? {})).toEqual(Object.entries(labels));
    expect(Object.getPrototypeOf(stored)).toBe(Object.prototype);

    expect(repository.stampTerminal(first, TRUNCATED)).toBe(true);
    expect(repository.get(first)?.terminal).toEqual(TRUNCATED);
    expect(repository.get(second)?.terminal).toBeUndefined();
    expect(repository.listOpen().map(({ id }) => id)).toEqual([neighbor, second]);
    expect(repository.listOpenEpisodes()).toEqual(inFull());
    expect(repository.stampTerminal(second, KILLED)).toBe(true);
    expect(repository.openOf(labeled.seat)).toEqual([]);
    expect(repository.listOpenEpisodes()).toEqual(repository.openOf(seatNamed("eli-2")));
    expect(repository.stampTerminal(neighbor, KILLED)).toBe(true);
    expect(repository.listOpen()).toEqual([]);
    expect(repository.listOpenEpisodes()).toEqual([]);
  });
}

function labelTests(create: () => EpisodeRepository): void {
  test("a released label can be reused without a late stamp claiming the new episode, and names the latest one", () => {
    const repository = create();
    expect(repository.hasLabel("ep-1")).toBe(false);
    const id = repository.open(episodeFor("eli-1", "ep-1"));
    expect(repository.hasLabel("ep-1")).toBe(true);
    expect(repository.hasLabel("ep-2")).toBe(false);
    expect(() => repository.open(episodeFor("eli-2", "ep-1"))).toThrow();
    expect(repository.listOpen()).toHaveLength(1);
    expect(repository.hasLabel("ep-1")).toBe(true);
    expect(repository.stampTerminal(id, KILLED)).toBe(true);
    expect(repository.hasLabel("ep-1")).toBe(false);
    expect(repository.openOf(seatNamed("eli-1"))).toEqual([]);

    const tags = parseLabels('{"run":"r-9","__proto__":"safe"}');
    const worker = { ...episodeFor("eli-2", "ep-1"), kind: "worker", isEphemeral: true, tags } as const;
    const next = repository.open(worker);
    expect(repository.stampTerminal(id, TRUNCATED)).toBe(false);
    expect(repository.get(id)?.terminal).toEqual(KILLED);
    expect(repository.hasLabel("ep-1")).toBe(true);
    expect(repository.listOpen().map((episode) => episode.id)).toEqual([next]);
    expect([id, next].map((episode) => repository.get(episode)?.label)).toEqual(["ep-1", "ep-1"]);
    const latest = repository.latestLabeled("ep-1");
    expect(latest).toEqual(repository.get(next));
    expect(latest).toMatchObject({ kind: "worker", isEphemeral: true });
    expect(Object.entries(latest?.tags ?? {})).toEqual(Object.entries(tags));
    expect(Object.getPrototypeOf(latest?.tags)).toBe(Object.prototype);

    repository.stampTerminal(next, endedAt("natural", DRAIN_AT));
    const last = repository.open(episodeFor("eli-2", "ep-1"));
    repository.stampTerminal(last, endedAt("natural", DRAIN_AT));
    repository.open(episodeFor("eli-2", undefined));
    repository.renameSeat(last, seatNamed("desk-2"));
    expect(repository.latestLabeled("ep-1")).toEqual(repository.get(last));
    expect(repository.latestLabeled("another")).toBeUndefined();
  });
}

/** When the drains in the tests below stamped their seats, earliest first. */
const EARLY_DRAIN_AT = 1500;
const DRAIN_AT = 2000;
const LATE_DRAIN_AT = 2500;

/** A drain's stamp at `at`. */
function shutDownAt(at: number): TerminalStamp {
  return { reason: "daemonShutdown", at, exit: undefined, cause: undefined };
}

function endedAt(reason: TerminalStamp["reason"], at: number): TerminalStamp {
  return { reason, at, exit: undefined, cause: undefined };
}

function recoveryTests(create: () => EpisodeRepository): void {
  test("drain, stop and reboot select distinct terminal reasons in opening order at the inclusive cutoff", () => {
    const repository = create();
    repository.open(episodeFor("still-open", undefined));
    const ends: readonly (readonly [string, TerminalStamp])[] = [
      ["old-signal", endedAt("signaled", EARLY_DRAIN_AT)],
      ["old-drain", shutDownAt(EARLY_DRAIN_AT)],
      ["drained", shutDownAt(DRAIN_AT)],
      ["late-drain", shutDownAt(LATE_DRAIN_AT)],
      ["signaled", endedAt("signaled", DRAIN_AT)],
      ["truncated", TRUNCATED],
      ["truncated-at-cutoff", endedAt("faultTruncated", DRAIN_AT)],
      ["hung-up", { ...endedAt("signaled", DRAIN_AT), exit: { code: undefined, signal: "SIGHUP" } }],
      ["terminated", { ...endedAt("signaled", DRAIN_AT), exit: { code: undefined, signal: "SIGTERM" } }],
      ["interrupted", { ...endedAt("signaled", DRAIN_AT), exit: { code: undefined, signal: "SIGINT" } }],
      ["killed", KILLED],
      ["failed", endedAt("spawnFailed", DRAIN_AT)],
      ["completed", endedAt("natural", DRAIN_AT)],
    ];
    const episodes = ends.map(([seat, stamp]) => ({
      id: repository.open(episodeFor(seat, undefined)),
      stamp,
    }));
    for (const { id, stamp } of episodes.reverse()) {
      repository.stampTerminal(id, stamp);
    }
    const drained = ["drained", "late-drain"];
    const ended = [
      ...drained,
      "signaled",
      "truncated",
      "truncated-at-cutoff",
      "hung-up",
      "terminated",
      "interrupted",
      "completed",
    ];
    expect(repository.listShutDownSince(EARLY_DRAIN_AT)).toEqual(["old-drain", ...drained].map(seatNamed));
    expect(repository.listShutDownSince(DRAIN_AT)).toEqual(drained.map(seatNamed));
    expect(repository.listShutDownSince(LATE_DRAIN_AT + 1)).toEqual([]);
    expect(repository.listEndedSince(EARLY_DRAIN_AT)).toEqual(
      ["old-signal", "old-drain", ...ended].map(seatNamed),
    );
    expect(repository.listEndedSince(DRAIN_AT)).toEqual(ended.map(seatNamed));
    expect(repository.listEndedSince(DRAIN_AT + 1)).toEqual(["late-drain", "truncated"].map(seatNamed));
    expect(repository.listRebootableSince(DRAIN_AT)).toEqual(
      ["still-open", ...drained, "truncated", "truncated-at-cutoff", "hung-up", "terminated"].map(seatNamed),
    );
  });
}

function supersededTests(create: () => EpisodeRepository): void {
  test("restarts and deliberate stops supersede earlier interruptions even when stamped out of order", () => {
    const repository = create();
    repository.stampTerminal(repository.open(episodeFor("truncated", undefined)), TRUNCATED);
    const drained = repository.open(episodeFor("drained", undefined));
    repository.stampTerminal(drained, shutDownAt(DRAIN_AT));
    const interrupted = repository.open(episodeFor("interrupted", undefined));
    repository.stampTerminal(interrupted, endedAt("signaled", DRAIN_AT));
    const older = repository.open(episodeFor("late", undefined));
    const hungUp = repository.open(episodeFor("hung-up", undefined));
    repository.stampTerminal(hungUp, {
      ...endedAt("signaled", DRAIN_AT),
      exit: { code: undefined, signal: "SIGHUP" },
    });
    repository.open(episodeFor("drained", undefined));
    repository.open(episodeFor("interrupted", undefined));
    repository.open(episodeFor("running", undefined));
    repository.stampTerminal(repository.open(episodeFor("late", undefined)), KILLED);
    expect(repository.stampTerminal(older, shutDownAt(LATE_DRAIN_AT))).toBe(true);
    repository.stampTerminal(repository.open(episodeFor("hung-up", undefined)), KILLED);
    expect(repository.listShutDownSince(0)).toEqual([]);
    expect(repository.listEndedSince(0)).toEqual([seatNamed("truncated")]);
    expect(repository.listRebootableSince(DRAIN_AT)).toEqual(
      ["truncated", "drained", "interrupted", "running"].map(seatNamed),
    );
  });
}

/** The behavior every `EpisodeRepository` adapter must show, the SQLite one included. */
export function runEpisodeRepositoryContract(name: string, create: () => EpisodeRepository): void {
  describe(`${name} satisfies the episode repository contract`, () => {
    openingTests(create);
    labelTests(create);
    recoveryTests(create);
    supersededTests(create);
    renameTests(create);
    processStartTests(create);
    leaderStartTests(create);
    foundAgainTests(create);
  });
}
