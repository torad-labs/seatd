import { expect, test } from "bun:test";
import { type ProcessStart, parseProcessStart } from "@seatd/host/process-start";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { NO_LABELS } from "#kernel/label-map.ts";
import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { EpisodeRepository } from "./episode.repository.ts";

/*
 * When a seat's process began, as every episode repository dates it (docs/architecture.md section 4): a pipe seat's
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

function startNamed(raw: string): ProcessStart {
  const parsed = parseProcessStart(raw);
  if (parsed === undefined) {
    throw new Error(`bad process start in contract: ${raw}`);
  }
  return parsed;
}

const SEAT = seatNamed("desk-1");
const SCOPE = scopeNamed("seatd-spawn-desk-1-0abc.scope");
const OTHER_SCOPE = scopeNamed("seatd-spawn-desk-1-0def.scope");

/** Opens an episode of `desk-1`'s process, or another seat's, and ends it as a planned stop of the daemon ends it. */
function ran(
  repository: EpisodeRepository,
  episode: {
    readonly pid: number;
    readonly leaderStart?: ProcessStart;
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
  test("a process keeps its first start through every adoption, scoped or not, until another process replaces it", () => {
    const repository = create();
    const bare = seatNamed("desk-2");
    for (const startedAt of [LAUNCHED_AT, TAKEN_AGAIN_AT, TAKEN_LATER_AT]) {
      const label = `started at ${startedAt}`;
      const isOpen = startedAt === TAKEN_LATER_AT;
      ran(repository, { pid: PID, scope: SCOPE, startedAt }, { isOpen });
      ran(repository, { pid: PID, scope: undefined, startedAt }, { seat: bare, isOpen });
      expect(repository.processStartOf(SEAT, { pid: PID, scope: SCOPE }), label).toBe(LAUNCHED_AT);
      expect(repository.processStartOf(bare, { pid: PID, scope: undefined }), label).toBe(LAUNCHED_AT);
      expect(repository.processStartOf(bare, { pid: PID, scope: SCOPE }), label).toBeUndefined();
    }

    // Another seat may run a process with the old pid and scope, which says nothing about this one.
    const replacedAt = TAKEN_LATER_AT + 1;
    ran(repository, { pid: OTHER_PID, scope: OTHER_SCOPE, startedAt: replacedAt });
    ran(repository, { pid: PID, scope: SCOPE, startedAt: LAUNCHED_AT }, { seat: seatNamed("desk-3") });
    expect(repository.processStartOf(SEAT, { pid: PID, scope: SCOPE })).toBeUndefined();
    expect(repository.processStartOf(SEAT, { pid: OTHER_PID, scope: SCOPE })).toBeUndefined();
    expect(repository.processStartOf(SEAT, { pid: PID, scope: OTHER_SCOPE })).toBeUndefined();
    expect(repository.processStartOf(seatNamed("desk-4"), { pid: PID, scope: SCOPE })).toBeUndefined();
    expect(repository.processStartOf(SEAT, { pid: OTHER_PID, scope: OTHER_SCOPE })).toBe(replacedAt);

    const reusedAt = TAKEN_LATER_AT + 2;
    ran(repository, { pid: PID, scope: SCOPE, startedAt: reusedAt });
    expect(repository.processStartOf(SEAT, { pid: PID, scope: SCOPE })).toBe(reusedAt);
  });
}

/** Which life of its pid an episode's process is, as every episode repository keeps it, which the same contract runs. */
export function leaderStartTests(create: () => EpisodeRepository): void {
  test("an episode keeps the start of its process, and the next program's once that takes its place", () => {
    const repository = create();
    const first = startNamed("81234");
    const next = startNamed("90210");
    const id = ran(repository, { pid: PID, leaderStart: first, scope: SCOPE, startedAt: LAUNCHED_AT });
    expect(repository.latestOf(SEAT)).toMatchObject({ id, pid: PID, leaderStart: first });
    repository.replaceProcess(id, { pid: OTHER_PID, leaderStart: next });
    expect(repository.latestOf(SEAT)).toMatchObject({ id, pid: OTHER_PID, leaderStart: next });
    repository.replaceProcess(id, { pid: PID });
    expect(repository.latestOf(SEAT)?.leaderStart).toBeUndefined();
  });
}

/** How an episode is found again once its seat has another program or another name, which the same contract runs. */
export function foundAgainTests(create: () => EpisodeRepository): void {
  test("the latest adoption follows a pipe through a model switch, not a subsequent namesake", () => {
    const repository = create();
    const launch = { pid: PID, scope: undefined, startedAt: LAUNCHED_AT };
    const pipeOrigin = ran(repository, launch);
    const adoption = ran(repository, { ...launch, pipeOrigin }, { isOpen: true });
    repository.replaceProcess(adoption, { pid: OTHER_PID });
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
}
