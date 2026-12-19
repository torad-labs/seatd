import type { EpisodeId } from "#kernel/episode-id.ts";
import { formatPrincipal, type Principal } from "#kernel/principal.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatRecord } from "./seat.types.ts";
import type { SeatCore } from "./seat-core.service.ts";
import { leaderLifeOf } from "./seat-leader-life.service.ts";
import type { SeatLaunchFacts, SeatSummary } from "./seat-service-deps.port.ts";
import { exitOf, hasExited, scopeOf } from "./seat-state-view.policy.ts";

function requesterOf(requester: Principal | undefined): string | undefined {
  if (requester === undefined) {
    return undefined;
  }
  return formatPrincipal(requester);
}

/** Stands in an argv for the harness session it resumes, which no verb answers (15-fleet-commands.md section 5). */
const SESSION_STAND_IN = "{session}";

/** The argv with the resumed session written as `{session}` wherever it appears. */
function withoutSession(argv: readonly string[], session: string | undefined): readonly string[] {
  if (session === undefined || session.length === 0) {
    return argv;
  }
  return argv.map((argument) => argument.replaceAll(session, SESSION_STAND_IN));
}

function summaryOf(core: SeatCore, record: SeatRecord): SeatSummary {
  const runtime = core.runtimes.get(record.seat);
  let id: string | undefined;
  if (record.episode !== undefined) {
    id = formatSeatId(record.episode);
  }
  return {
    seat: record.seat,
    name: core.callings.get(record.seat)?.name ?? record.seat,
    pid: record.pid,
    leaderStart: leaderLifeOf(runtime, record.pid)?.start,
    scope: scopeOf(record.state),
    episodeLabel: record.episodeLabel,
    hasExited: hasExited(record.state),
    exit: exitOf(record.state),
    workDir: runtime?.workDir,
    group: runtime?.request?.group,
    work: runtime?.request?.work,
    isPipe: runtime?.external !== undefined,
    hostSession: runtime?.external?.hostSession,
    run: record.run,
    launch: launchFactsOf(core, record.seat),
    id,
    kind: runtime?.classification.kind,
    isEphemeral: runtime?.classification.isEphemeral,
    tags: runtime?.classification.tags,
  };
}

/**
 * What the seat's generation runs and who started it, from its runtime, which an adopted seat's tag filled in. The
 * session it resumes is left out of its argv.
 */
export function launchFactsOf(core: SeatCore, seat: SeatName): SeatLaunchFacts | undefined {
  const runtime = core.runtimes.get(seat);
  if (runtime === undefined) {
    return undefined;
  }
  const argv = runtime.launched?.argv ?? runtime.request?.isolation?.argv;
  const extra: { isolation?: SeatLaunchFacts["isolation"] } = {};
  if (runtime.request?.isolation !== undefined) {
    extra.isolation = core.deps.isolation?.summary(runtime.request.isolation.resourceId);
  }
  return {
    ...extra,
    argv: argv && withoutSession(argv, runtime.request?.session),
    workDir: runtime.workDir,
    requester: requesterOf(runtime.request?.requester),
    startedAt: runtime.launched?.startedAt,
  };
}

/**
 * One row of the `list` verb for every seat the registry holds. Where the seat works, its group and its work label
 * come from its generation's launch, which an adopted seat's tag carried over, so a seat taken over or exited keeps
 * them.
 */
export function listSeats(core: SeatCore): readonly SeatSummary[] {
  return core.deps.registry.live().map((record) => summaryOf(core, record));
}

/**
 * The one seat's row of `list`, found by its name: a caller that wants one seat, as status does for each seat of a
 * `list`, never builds every seat's row to find it (10-hot-path-and-performance.md, Reading the seats).
 */
export function seatSummary(core: SeatCore, seat: SeatName): SeatSummary | undefined {
  const record = core.deps.registry.get(seat);
  if (record === undefined) {
    return undefined;
  }
  return summaryOf(core, record);
}

export function isSeatAlive(core: SeatCore, seat: SeatName): boolean {
  const kind = core.deps.registry.get(seat)?.state.kind;
  return kind === "spawning" || kind === "live" || kind === "killing";
}

/**
 * Whether a new attach token may be minted for `seat`: its process is starting or running. A seat being killed has
 * had its tokens revoked already, and one minted after that would outlive it into the next seat of that name.
 */
export function isSeatAttachable(core: SeatCore, seat: SeatName): boolean {
  const kind = core.deps.registry.get(seat)?.state.kind;
  return kind === "spawning" || kind === "live";
}

/**
 * Whether a new declaration must not take `seat`: a live generation, or a spawn waiting before it can register.
 * The latter has no registry row yet, but `startSpawn` tracks it synchronously before control returns.
 */
export function isSeatNameHeld(core: SeatCore, seat: SeatName): boolean {
  if (isSeatAlive(core, seat) || core.spawnsInFlight.has(seat)) {
    return true;
  }
  // A running seat renamed to this name answers to it, so no other seat may take it (33-session-names.md section 5).
  const renamed = core.keysByName.get(seat);
  return renamed !== undefined && renamed !== seat && isSeatAlive(core, renamed);
}

/** The generation that is live now, regardless of labels. */
export function liveRunOf(core: SeatCore, seat: SeatName): EpisodeId | undefined {
  const record = core.deps.registry.get(seat);
  if (record?.state.kind === "live") {
    return record.episode;
  }
  return undefined;
}

/** A running seat's labeled episode, which an attach client's writes into the seat are attributed to. */
export function liveEpisodeOf(
  core: SeatCore,
  seat: SeatName,
): { readonly episode: EpisodeId; readonly label: string } | undefined {
  const record = core.deps.registry.get(seat);
  if (record?.state.kind !== "live" || record.episode === undefined || record.episodeLabel === undefined) {
    return undefined;
  }
  return { episode: record.episode, label: record.episodeLabel };
}

/** The seat whose current generation runs in this scope, which names the scopes a group's status lists. */
export function seatOfScope(core: SeatCore, scope: string): SeatName | undefined {
  return core.deps.registry.live().find((record) => scopeOf(record.state) === scope)?.seat;
}
