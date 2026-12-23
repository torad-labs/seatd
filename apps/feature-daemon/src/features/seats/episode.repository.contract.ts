import { describe, expect, test } from "bun:test";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { type LabelMap, NO_LABELS } from "#kernel/label-map.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { EpisodeRepository, NewEpisode, TerminalStamp } from "./episode.repository.ts";
import { classificationTests, parseLabels } from "./episode-classification.contract.ts";
import { foundAgainTests, processStartTests } from "./episode-process-start.contract.ts";
import { renameTests } from "./episode-rename.contract.ts";

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in contract: ${raw}`);
  }
  return parsed.value;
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
  test("simultaneous episodes of one seat retain independent ids, metadata and open state", () => {
    const repository = create();
    const labels = parseLabels(
      '{"episodeLabel":"ep-1","policyLineage.seed":"7","run":"nightly-12","__proto__":"x"}',
    );
    const labeled = { ...episodeFor("eli-1", "ep-1"), labels };
    const first = repository.open(labeled);
    expect(repository.listOpen()).toEqual([
      { id: first, seat: labeled.seat, label: "ep-1", startedAt: 1000 },
    ]);
    expect(repository.openOf(labeled.seat)[0]).toEqual(repository.get(first));
    const second = repository.open(episodeFor("eli-1", undefined));
    expect(repository.stampTerminal(UNKNOWN_EPISODE, KILLED)).toBe(false);
    expect(repository.get(UNKNOWN_EPISODE)).toBeUndefined();
    expect(second).not.toBe(first);
    expect(repository.listOpen()).toHaveLength(2);
    expect(repository.get(second)?.labels).toEqual({});
    expect(repository.openOf(labeled.seat).map((episode) => episode.id)).toEqual([first, second]);
    expect(repository.get(first)).toEqual({
      ...labeled,
      id: first,
      kind: "interactive",
      isEphemeral: false,
      tags: {},
      terminal: undefined,
    });
    const stored = repository.get(first)?.labels;
    if (stored === undefined) {
      throw new Error("expected the episode's labels");
    }
    expect(Object.entries(stored)).toEqual(Object.entries(labels));
    expect(Object.getPrototypeOf(stored)).toBe(Object.prototype);
    expect(repository.stampTerminal(first, TRUNCATED)).toBe(true);
    expect(repository.listOpen().map((episode) => episode.id)).toEqual([second]);
    expect(repository.get(first)?.terminal).toEqual(TRUNCATED);
    expect(repository.get(second)?.terminal).toBeUndefined();
  });

  test("a released label can be reused without a late stamp claiming the new episode", () => {
    const repository = create();
    expect(repository.hasLabel("ep-1")).toBe(false);
    const id = repository.open(episodeFor("eli-1", "ep-1"));
    expect(repository.hasLabel("ep-1")).toBe(true);
    expect(repository.hasLabel("ep-2")).toBe(false);
    expect(() => repository.open(episodeFor("eli-2", "ep-1"))).toThrow();
    expect(repository.stampTerminal(id, KILLED)).toBe(true);
    expect(repository.hasLabel("ep-1")).toBe(false);
    expect(repository.openOf(seatNamed("eli-1"))).toEqual([]);
    const next = repository.open(episodeFor("eli-2", "ep-1"));
    expect(repository.stampTerminal(id, TRUNCATED)).toBe(false);
    expect(repository.get(id)?.terminal).toEqual(KILLED);
    expect(repository.hasLabel("ep-1")).toBe(true);
    expect(repository.listOpen().map((episode) => episode.id)).toEqual([next]);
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

function shutDownTests(create: () => EpisodeRepository): void {
  test("the seats a drain stamped since a moment are listed once each, in the order their episodes opened", () => {
    const repository = create();
    const before = repository.open(episodeFor("eli-1", undefined));
    const first = repository.open(episodeFor("eli-2", undefined));
    const second = repository.open(episodeFor("eli-3", undefined));
    repository.stampTerminal(before, shutDownAt(EARLY_DRAIN_AT));
    repository.stampTerminal(second, shutDownAt(LATE_DRAIN_AT));
    repository.stampTerminal(first, shutDownAt(DRAIN_AT));

    expect(repository.listShutDownSince(DRAIN_AT)).toEqual([seatNamed("eli-2"), seatNamed("eli-3")]);
    expect(repository.listShutDownSince(EARLY_DRAIN_AT)).toEqual([
      seatNamed("eli-1"),
      seatNamed("eli-2"),
      seatNamed("eli-3"),
    ]);
    expect(repository.listShutDownSince(LATE_DRAIN_AT + 1)).toEqual([]);
  });

  test("only the newest episode counts, even when a drain finishes after its successor", () => {
    const repository = create();
    const drainedThenStarted = repository.open(episodeFor("eli-1", undefined));
    repository.stampTerminal(drainedThenStarted, shutDownAt(DRAIN_AT));
    repository.open(episodeFor("eli-1", undefined));
    const older = repository.open(episodeFor("eli-2", undefined));
    const killed = repository.open(episodeFor("eli-2", undefined));
    repository.stampTerminal(killed, KILLED);
    repository.stampTerminal(older, shutDownAt(LATE_DRAIN_AT));
    const truncated = repository.open(episodeFor("eli-3", undefined));
    repository.stampTerminal(truncated, TRUNCATED);
    repository.open(episodeFor("eli-4", undefined));

    expect(repository.listShutDownSince(0)).toEqual([]);
    expect(repository.listEndedSince(0)).toEqual([seatNamed("eli-3")]);
  });
}

/** The ends a seat's newest episode can have, each stamped on a seat of its own in the test below, in order. */
const EVERY_END: readonly TerminalStamp["reason"][] = [
  "daemonShutdown",
  "signaled",
  "natural",
  "faultTruncated",
  "killed",
  "spawnFailed",
];

function endedAt(reason: TerminalStamp["reason"], at: number): TerminalStamp {
  return { reason, at, exit: undefined, cause: undefined };
}

function endedTests(create: () => EpisodeRepository): void {
  test("the seats anything but a kill or a failed spawn ended since a moment are listed once each, in the order their episodes opened", () => {
    const repository = create();
    const before = repository.open(episodeFor("eli-0", undefined));
    repository.stampTerminal(before, endedAt("signaled", EARLY_DRAIN_AT));
    for (const [index, reason] of EVERY_END.entries()) {
      repository.stampTerminal(
        repository.open(episodeFor(`eli-${index + 1}`, undefined)),
        endedAt(reason, DRAIN_AT),
      );
    }

    expect(repository.listEndedSince(DRAIN_AT + 1)).toEqual([]);
    expect(repository.listEndedSince(DRAIN_AT)).toEqual(["eli-1", "eli-2", "eli-3", "eli-4"].map(seatNamed));
    expect(repository.listEndedSince(EARLY_DRAIN_AT)).toEqual(
      ["eli-0", "eli-1", "eli-2", "eli-3", "eli-4"].map(seatNamed),
    );
    // Restart the signaled seat next to a new, still-running seat.
    repository.open(episodeFor("eli-2", undefined));
    repository.open(episodeFor("eli-7", undefined));
    expect(repository.listEndedSince(0)).toEqual(["eli-0", "eli-1", "eli-3", "eli-4"].map(seatNamed));
  });
}

function rebootTests(create: () => EpisodeRepository): void {
  test("a changed boot restores interrupted latest episodes and excludes deliberately ended or completed seats", () => {
    const repository = create();
    repository.open(episodeFor("still-open", undefined));
    const ends: readonly (readonly [string, TerminalStamp])[] = [
      ["drained", shutDownAt(DRAIN_AT)],
      ["truncated", TRUNCATED],
      ["hung-up", { ...endedAt("signaled", DRAIN_AT), exit: { code: undefined, signal: "SIGHUP" } }],
      ["terminated", { ...endedAt("signaled", DRAIN_AT), exit: { code: undefined, signal: "SIGTERM" } }],
      ["interrupted", { ...endedAt("signaled", DRAIN_AT), exit: { code: undefined, signal: "SIGINT" } }],
      ["killed", KILLED],
      ["failed", endedAt("spawnFailed", DRAIN_AT)],
      ["completed", endedAt("natural", DRAIN_AT)],
      ["old-drain", shutDownAt(EARLY_DRAIN_AT)],
    ];
    for (const [seat, terminal] of ends) {
      repository.stampTerminal(repository.open(episodeFor(seat, undefined)), terminal);
    }
    expect(repository.listRebootableSince(DRAIN_AT)).toEqual(
      ["still-open", "drained", "truncated", "hung-up", "terminated"].map(seatNamed),
    );
    // A manual stop of a newer episode also excludes an older interrupted episode of the same seat.
    repository.stampTerminal(repository.open(episodeFor("hung-up", undefined)), KILLED);
    expect(repository.listRebootableSince(DRAIN_AT)).not.toContain(seatNamed("hung-up"));
  });
}

/** The behavior every `EpisodeRepository` adapter must show, the SQLite one included. */
export function runEpisodeRepositoryContract(name: string, create: () => EpisodeRepository): void {
  describe(`${name} satisfies the episode repository contract`, () => {
    openingTests(create);
    classificationTests(create, episodeFor);
    shutDownTests(create);
    endedTests(create);
    rebootTests(create);
    renameTests(create);
    processStartTests(create);
    foundAgainTests(create);
  });
}
