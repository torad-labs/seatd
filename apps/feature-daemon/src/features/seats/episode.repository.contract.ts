import { describe, expect, test } from "bun:test";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { type LabelMap, NO_LABELS } from "#kernel/label-map.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { EpisodeRepository, NewEpisode, TerminalStamp } from "./episode.repository.ts";
import { processStartTests } from "./episode-process-start.contract.ts";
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
  test("an opened episode is open and stored as given", () => {
    const repository = create();
    const id = repository.open(episodeFor("eli-1", "ep-1"));
    expect(repository.listOpen()).toEqual([{ id, seat: seatNamed("eli-1"), label: "ep-1", startedAt: 1000 }]);
    expect(repository.get(id)).toEqual({ ...episodeFor("eli-1", "ep-1"), id, terminal: undefined });
    expect(repository.openOf(seatNamed("eli-1"))[0]).toEqual(repository.get(id));
  });

  test("an episode keeps the labels it was opened with, a __proto__ key among them", () => {
    const repository = create();
    const labels = parseLabels(
      '{"episodeLabel":"ep-1","policyLineage.seed":"7","run":"nightly-12","__proto__":"x"}',
    );
    const id = repository.open({ ...episodeFor("eli-1", "ep-1"), labels });
    const stored = repository.get(id)?.labels;
    if (stored === undefined) {
      throw new Error("expected the episode's labels");
    }
    expect(Object.entries(stored)).toEqual(Object.entries(labels));
    expect(Object.getPrototypeOf(stored)).toBe(Object.prototype);
  });

  test("an episode opened with no labels reads back as an empty map", () => {
    const repository = create();
    const id = repository.open(episodeFor("eli-1", undefined));
    expect(repository.get(id)?.labels).toEqual({});
  });

  test("each episode gets its own id", () => {
    const repository = create();
    const first = repository.open(episodeFor("eli-1", undefined));
    const second = repository.open(episodeFor("eli-1", undefined));
    expect(first).not.toBe(second);
    expect(repository.listOpen()).toHaveLength(2);
    expect(repository.openOf(seatNamed("eli-1")).map((episode) => episode.id)).toEqual([first, second]);
  });
}

function stampTests(create: () => EpisodeRepository): void {
  test("the first stamp wins and a later one is refused", () => {
    const repository = create();
    const id = repository.open(episodeFor("eli-1", undefined));
    expect(repository.stampTerminal(id, KILLED)).toBe(true);
    expect(repository.stampTerminal(id, TRUNCATED)).toBe(false);
    expect(repository.get(id)?.terminal).toEqual(KILLED);
  });

  test("a stamped episode is no longer open", () => {
    const repository = create();
    const stamped = repository.open(episodeFor("eli-1", undefined));
    const open = repository.open(episodeFor("eli-2", undefined));
    repository.stampTerminal(stamped, TRUNCATED);
    expect(repository.listOpen().map((episode) => episode.id)).toEqual([open]);
    expect(repository.openOf(seatNamed("eli-1"))).toEqual([]);
    expect(repository.get(stamped)?.terminal).toEqual(TRUNCATED);
  });

  test("stamping an unknown episode changes nothing", () => {
    const repository = create();
    expect(repository.stampTerminal(UNKNOWN_EPISODE, KILLED)).toBe(false);
    expect(repository.get(UNKNOWN_EPISODE)).toBeUndefined();
  });
}

function labelTests(create: () => EpisodeRepository): void {
  test("a label is taken once it is opened, and only a label is", () => {
    const repository = create();
    expect(repository.hasLabel("ep-1")).toBe(false);
    repository.open(episodeFor("eli-1", "ep-1"));
    repository.open(episodeFor("eli-2", undefined));
    repository.open(episodeFor("eli-3", undefined));
    expect(repository.hasLabel("ep-1")).toBe(true);
    expect(repository.hasLabel("ep-2")).toBe(false);
  });

  test("a label stays taken while its episode is open", () => {
    const repository = create();
    repository.open(episodeFor("eli-1", "ep-1"));
    expect(() => repository.open(episodeFor("eli-2", "ep-1"))).toThrow();
    expect(repository.hasLabel("ep-1")).toBe(true);
  });

  test("a label is free again once its episode ends", () => {
    const repository = create();
    const id = repository.open(episodeFor("eli-1", "ep-1"));
    repository.stampTerminal(id, KILLED);
    expect(repository.hasLabel("ep-1")).toBe(false);
    expect(() => repository.open(episodeFor("eli-2", "ep-1"))).not.toThrow();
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

  test("only a seat's newest episode counts: one started again since, or ended another way, is not listed", () => {
    const repository = create();
    const drainedThenStarted = repository.open(episodeFor("eli-1", undefined));
    repository.stampTerminal(drainedThenStarted, shutDownAt(DRAIN_AT));
    repository.open(episodeFor("eli-1", undefined));
    const killed = repository.open(episodeFor("eli-2", undefined));
    repository.stampTerminal(killed, KILLED);
    const truncated = repository.open(episodeFor("eli-3", undefined));
    repository.stampTerminal(truncated, TRUNCATED);
    repository.open(episodeFor("eli-4", undefined));

    expect(repository.listShutDownSince(0)).toEqual([]);
  });

  test("a seat whose episode a drain stamped after a newer one of it opened is not listed", () => {
    const repository = create();
    const older = repository.open(episodeFor("eli-1", undefined));
    const newer = repository.open(episodeFor("eli-1", undefined));
    repository.stampTerminal(newer, KILLED);
    repository.stampTerminal(older, shutDownAt(DRAIN_AT));

    expect(repository.listShutDownSince(0)).toEqual([]);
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

    expect(repository.listEndedSince(DRAIN_AT)).toEqual(["eli-1", "eli-2", "eli-3", "eli-4"].map(seatNamed));
    expect(repository.listEndedSince(EARLY_DRAIN_AT)[0]).toBe(seatNamed("eli-0"));
  });

  test("only a seat's newest episode counts: one started again since, or still running, is not listed", () => {
    const repository = create();
    const endedThenStarted = repository.open(episodeFor("eli-1", undefined));
    repository.stampTerminal(endedThenStarted, endedAt("signaled", DRAIN_AT));
    repository.open(episodeFor("eli-1", undefined));
    repository.open(episodeFor("eli-2", undefined));

    expect(repository.listEndedSince(0)).toEqual([]);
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
    stampTests(create);
    labelTests(create);
    shutDownTests(create);
    endedTests(create);
    rebootTests(create);
    renameTests(create);
    processStartTests(create);
  });
}
