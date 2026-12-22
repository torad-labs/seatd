import { expect, test } from "bun:test";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { NO_LABELS } from "#kernel/label-map.ts";
import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { EpisodeRepository } from "./episode.repository.ts";

/*
 * When a seat's process began, as every episode repository dates it (32-pipe-seats.md section 4): a pipe seat's
 * process outlives each restart of the daemon, which opens an episode of it again when its caller registers it, so its
 * start is the earliest of the seat's episodes since the seat last ran another process.
 */

const PID = 4242;
const OTHER_PID = 4343;
const LAUNCHED_AT = 1000;
const TAKEN_AGAIN_AT = 9000;
const TAKEN_LATER_AT = 20_000;

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in contract: ${raw}`);
  }
  return parsed.value;
}

function scopeNamed(raw: string): ScopeName {
  const parsed = parseScopeName(raw);
  if (!parsed.ok) {
    throw new Error(`bad scope name in contract: ${raw}`);
  }
  return parsed.value;
}

const SEAT = seatNamed("desk-1");
const SCOPE = scopeNamed("seatd-spawn-desk-1-0abc.scope");
const OTHER_SCOPE = scopeNamed("seatd-spawn-desk-1-0def.scope");

/** Opens an episode of `desk-1`'s process, or another seat's, and ends it as a planned stop of the daemon ends it. */
function ran(
  repository: EpisodeRepository,
  episode: {
    readonly pid: number;
    readonly scope: ScopeName | undefined;
    readonly startedAt: number;
    readonly pipeOrigin?: EpisodeId;
  },
  options: { readonly seat?: SeatName; readonly isOpen?: boolean } = {},
): EpisodeId {
  const id = repository.open({
    seat: options.seat ?? SEAT,
    label: undefined,
    provider: "/usr/bin/claude",
    labels: NO_LABELS,
    ...episode,
  });
  if (options.isOpen !== true) {
    repository.stampTerminal(id, {
      reason: "faultTruncated",
      at: episode.startedAt + 1,
      exit: undefined,
      cause: "seatd stopped while the seat's caller held its process",
    });
  }
  return id;
}

/** The process-start half of the episode repository's contract, which `runEpisodeRepositoryContract` runs. */
export function processStartTests(create: () => EpisodeRepository): void {
  test("a process's start is the earliest of the seat's episodes of it, through each restart that took it again", () => {
    const repository = create();
    ran(repository, { pid: PID, scope: SCOPE, startedAt: LAUNCHED_AT });
    // An episode a restart opened at the moment it took the process again, as the daemon did before it dated them.
    ran(repository, { pid: PID, scope: SCOPE, startedAt: TAKEN_AGAIN_AT });
    ran(repository, { pid: PID, scope: SCOPE, startedAt: TAKEN_LATER_AT }, { isOpen: true });
    expect(repository.processStartOf(SEAT, { pid: PID, scope: SCOPE })).toBe(LAUNCHED_AT);
  });

  test("the episodes of a process the seat ran before another are no part of a later one's, whatever its pid", () => {
    const repository = create();
    ran(repository, { pid: PID, scope: SCOPE, startedAt: LAUNCHED_AT });
    ran(repository, { pid: OTHER_PID, scope: OTHER_SCOPE, startedAt: TAKEN_AGAIN_AT });
    ran(repository, { pid: PID, scope: SCOPE, startedAt: TAKEN_LATER_AT });
    expect(repository.processStartOf(SEAT, { pid: PID, scope: SCOPE })).toBe(TAKEN_LATER_AT);
  });

  test("a seat whose newest episode is another process's, another seat's and a seat with none name no start", () => {
    const repository = create();
    ran(repository, { pid: PID, scope: SCOPE, startedAt: LAUNCHED_AT });
    ran(repository, { pid: OTHER_PID, scope: OTHER_SCOPE, startedAt: TAKEN_AGAIN_AT });
    ran(repository, { pid: PID, scope: SCOPE, startedAt: LAUNCHED_AT }, { seat: seatNamed("desk-2") });
    expect(repository.processStartOf(SEAT, { pid: PID, scope: SCOPE })).toBeUndefined();
    expect(repository.processStartOf(SEAT, { pid: OTHER_PID, scope: SCOPE })).toBeUndefined();
    expect(repository.processStartOf(seatNamed("desk-3"), { pid: PID, scope: SCOPE })).toBeUndefined();
  });

  test("the scope is part of the process, and a seat without one is matched by its pid alone", () => {
    const repository = create();
    ran(repository, { pid: PID, scope: undefined, startedAt: LAUNCHED_AT });
    ran(repository, { pid: PID, scope: undefined, startedAt: TAKEN_AGAIN_AT });
    expect(repository.processStartOf(SEAT, { pid: PID, scope: undefined })).toBe(LAUNCHED_AT);
    expect(repository.processStartOf(SEAT, { pid: PID, scope: SCOPE })).toBeUndefined();
  });
}

/** How an episode is found again once its seat has another program or another name, which the same contract runs. */
export function foundAgainTests(create: () => EpisodeRepository): void {
  test("the latest adoption follows a pipe through a model switch, not a subsequent namesake", () => {
    const repository = create();
    const launch = { pid: PID, scope: undefined, startedAt: LAUNCHED_AT };
    const pipeOrigin = ran(repository, launch);
    const adoption = ran(repository, { ...launch, pipeOrigin }, { isOpen: true });
    repository.replacePid(adoption, OTHER_PID);
    repository.stampTerminal(adoption, {
      at: TAKEN_AGAIN_AT,
      reason: "natural",
      exit: { code: 0, signal: undefined },
      cause: undefined,
    });
    const namesake = ran(repository, launch);
    expect(repository.latestOf(SEAT)?.id).toBe(namesake);
    expect(repository.latestAdoptionOf(pipeOrigin)).toMatchObject({
      id: adoption,
      pipeOrigin,
      pid: OTHER_PID,
      terminal: { exit: { code: 0 } },
    });
    expect(repository.latestAdoptionOf(namesake)).toBeUndefined();
  });

  test("the last episode under a label is found after its end and a rename", () => {
    const repository = create();
    const episode = {
      seat: SEAT,
      label: "session",
      provider: "claude",
      pid: PID,
      scope: undefined,
      startedAt: LAUNCHED_AT,
      labels: NO_LABELS,
    };
    const end = { at: TAKEN_AGAIN_AT, reason: "natural", exit: undefined, cause: undefined } as const;
    repository.stampTerminal(repository.open(episode), end);
    const last = repository.open(episode);
    repository.stampTerminal(last, end);
    repository.open({ ...episode, label: undefined });
    repository.renameSeat(last, seatNamed("desk-2"));
    expect(repository.latestLabeled("session")).toEqual(repository.get(last));
    expect(repository.latestLabeled("another")).toBeUndefined();
  });
}
