import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import { type LabelMap, NO_LABELS } from "#kernel/label-map.ts";
import type { Principal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatKind } from "#kernel/seat-classification.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatExit, SeatGone, SeatRunsDaemon, SeatState, SpawnRequest } from "./seat.types.ts";
import { isLedByDaemon, type SeatCore, type SeatGeneration } from "./seat-core.service.ts";
import { dispatch } from "./seat-dispatch.service.ts";
import { closeOutputLog } from "./seat-effects.service.ts";
import type { SeatForegroundProcess } from "./seat-foreground.port.ts";
import { hasChangedScope } from "./seat-leader-life.service.ts";
import { seatKeyOf, seatNameOf } from "./seat-names.service.ts";
import { launchFactsOf } from "./seat-queries.service.ts";
import type { SeatLaunchFacts, SpawnedSeat, SpawnFailure } from "./seat-service-deps.port.ts";
import { awaitSpawns, startSpawn } from "./seat-spawn.service.ts";
import { exitOf, pidOf, seatGone, seatRunsDaemon } from "./seat-state-view.policy.ts";

/**
 * How long a respawn waits for the seat it ends to settle: a scoped seat's stop may be retried 5 times 2 s apart
 * by default (`SeatLimits.scopeStops`), and this leaves twice that.
 */
const RESPAWN_END_DEADLINE_MS = 20_000;

/** The label key the core reads, which a respawned generation does not take over: each episode names its own. */
const EPISODE_LABEL_KEY = "episodeLabel";

/** Where a seat stands, as `seatInfo` names it; undefined for a name with no seat. */
function infoStateOf(state: SeatState): SeatInfo["state"] | undefined {
  switch (state.kind) {
    case "spawning":
    case "live":
      return state.kind;
    case "killing":
    case "exitedAwaitingScope":
      return "killing";
    case "settled":
    case "stuck":
      return "exited";
    default:
      return undefined;
  }
}

function hasEnded(core: SeatCore, seat: SeatName): boolean {
  const kind = core.deps.registry.get(seat)?.state.kind;
  return kind === undefined || kind === "settled";
}

/** Resolves true once the seat is gone or settled, false when the deadline passes first (a stuck scope). */
function waitUntilEnded(core: SeatCore, seat: SeatName): Promise<boolean> {
  if (hasEnded(core, seat)) {
    return Promise.resolve(true);
  }
  const { clock } = core.deps;
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const finish = (isEnded: boolean): void => {
    core.settleWaiters.delete(check);
    clock.clearTimer(timer);
    resolve(isEnded);
  };
  const check = (): void => {
    if (hasEnded(core, seat)) {
      finish(true);
    }
  };
  const timer = clock.setTimer(RESPAWN_END_DEADLINE_MS, (): void => finish(false));
  core.settleWaiters.add(check);
  return promise;
}

/** Ends the seat's current generation, if it runs, and waits for it to settle. */
async function endGeneration(core: SeatCore, seat: SeatName): Promise<boolean> {
  await awaitSpawns(core, seat);
  const record = core.deps.registry.get(seat);
  const runtime = core.runtimes.get(seat);
  if (record?.state.kind === "live" && runtime !== undefined) {
    dispatch({ core, seat, runtime }, { kind: "killRequested" });
    await runtime.pendingStop;
  }
  return waitUntilEnded(core, seat);
}

function withoutEpisodeLabel(labels: LabelMap): LabelMap {
  return Object.fromEntries(Object.entries(labels).filter(([key]) => key !== EPISODE_LABEL_KEY));
}

/** The spawn a respawn starts with: the last one, or for an adopted seat one made of the change's argv. */
function baseRequest(seat: SeatName, prior: SpawnRequest | undefined, change: RespawnChange): SpawnRequest {
  if (prior !== undefined) {
    return prior;
  }
  return {
    seat,
    provider: change.argv?.[0] ?? "",
    workDir: undefined,
    episodeLabel: undefined,
    extraArgs: [],
    env: {},
    model: undefined,
    labels: NO_LABELS,
    requester: change.requester,
  };
}

/** The last spawn with what the respawn changes: a field it leaves out keeps the last spawn's. */
function respawnRequest(
  seat: SeatName,
  prior: SpawnRequest | undefined,
  change: RespawnChange,
): SpawnRequest {
  const base = baseRequest(seat, prior, change);
  const { argv } = change;
  return {
    ...base,
    seat,
    recoveryAttempt: undefined,
    episodeLabel: undefined,
    labels: withoutEpisodeLabel(base.labels),
    provider: argv?.[0] ?? base.provider,
    extraArgs: argv?.slice(1) ?? base.extraArgs,
    workDir: change.workDir ?? base.workDir,
    env: change.env ?? base.env,
    unsetEnv: change.unsetEnv ?? base.unsetEnv,
    shouldRemainOnExit: change.shouldRemainOnExit ?? base.shouldRemainOnExit,
    outputLog: change.outputLog ?? base.outputLog,
    outputLogMaxBytes: change.outputLogMaxBytes ?? base.outputLogMaxBytes,
    size: change.size ?? base.size,
    requester: change.requester,
  };
}

/** One seat as `seatInfo` reports it, before the server adds who views it. */
export interface SeatInfo {
  readonly seat: SeatName;
  readonly state: "spawning" | "live" | "killing" | "exited";
  readonly pid: number | undefined;
  readonly exit: SeatExit | undefined;
  readonly foreground: SeatForegroundProcess | undefined;
  readonly isRetainedOnExit: boolean;
  readonly outputLog: AbsolutePath | undefined;
  /** What the seat runs, where, for whom and since when. */
  readonly launch: SeatLaunchFacts | undefined;
  /** The Claude Desktop session that started a pipe seat (32-pipe-seats.md section 3). */
  readonly hostSession: string | undefined;
  /** Optional classification (`"interactive"` default or `"worker"`). */
  readonly kind?: SeatKind | undefined;
  /** Whether the seat is marked ephemeral (`false` default). */
  readonly isEphemeral?: boolean | undefined;
  /** Bounded key/value metadata tags (`{}` default). */
  readonly tags?: Readonly<Record<string, string>> | undefined;
  /** Whether the seat's program runs in another scope than the seat's own. */
  readonly hasChangedScope: boolean;
}

/** What a respawn changes from the seat's last spawn. Each field left undefined keeps the last spawn's. */
export interface RespawnChange {
  /** The program and its arguments, replacing the last spawn's provider and extra arguments. */
  readonly argv: readonly string[] | undefined;
  readonly workDir: AbsolutePath | undefined;
  /** Replaces the last spawn's environment whole. */
  readonly env: Readonly<Record<string, string>> | undefined;
  readonly unsetEnv: readonly string[] | undefined;
  readonly shouldRemainOnExit: boolean | undefined;
  readonly outputLog: AbsolutePath | undefined;
  readonly outputLogMaxBytes?: number | undefined;
  /** The grid the new generation is born at; undefined keeps the last spawn's. */
  readonly size?: GridSize | undefined;
  readonly requester: Principal;
}

export type OutputLogRefusal = SeatGone | { readonly kind: "logRefused"; readonly reason: string };

export type RespawnFailure =
  | { readonly kind: "isolatedSeat"; readonly seat: SeatName }
  | SpawnFailure
  | SeatGone
  | SeatRunsDaemon
  /** An adopted seat with no argv: its last spawn was an earlier daemon's, which kept no request. */
  | { readonly kind: "noLastSpawn"; readonly seat: SeatName }
  /** The seat's process did not settle in time, its scope still stopping or stuck. */
  | { readonly kind: "stillEnding"; readonly seat: SeatName }
  /** A pipe seat: its caller started its process and owns its input, so the daemon cannot start it again. */
  | { readonly kind: "pipeSeat"; readonly seat: SeatName };

export async function seatInfoOf(core: SeatCore, seat: SeatName): Promise<SeatInfo | undefined> {
  const record = core.deps.registry.get(seat);
  const runtime = core.runtimes.get(seat);
  if (record === undefined || runtime === undefined) {
    return undefined;
  }
  const state = infoStateOf(record.state);
  if (state === undefined) {
    return undefined;
  }
  const pid = pidOf(record.state);
  let foreground: SeatForegroundProcess | undefined;
  if (state === "live" && pid !== undefined && runtime.request?.isolation === undefined) {
    foreground = await core.deps.foreground?.foregroundOf(pid);
  }
  return {
    seat,
    state,
    pid,
    exit: exitOf(record.state),
    foreground,
    isRetainedOnExit: runtime.isRetainedOnExit,
    outputLog: runtime.outputLog?.path,
    launch: launchFactsOf(core, seat),
    hostSession: runtime.external?.hostSession,
    kind: runtime.classification.kind,
    isEphemeral: runtime.classification.isEphemeral,
    tags: runtime.classification.tags,
    hasChangedScope: hasChangedScope(core, seat),
  };
}

/**
 * Copies every byte the seat's process writes from now on to `path`, appended, in place of any log it had; with
 * no path it stops the seat's log. A seat with no running process has nothing more to write, so it is gone here.
 */
export function setOutputLog(
  core: SeatCore,
  target: {
    readonly seat: SeatName;
    readonly path: AbsolutePath | undefined;
    readonly maxBytes?: number | undefined;
  },
): Result<AbsolutePath | undefined, OutputLogRefusal> {
  const { seat, path, maxBytes } = target;
  const runtime = core.runtimes.get(seat);
  if (core.deps.registry.get(seat)?.state.kind !== "live" || runtime === undefined) {
    return seatGone(seat);
  }
  const generation: SeatGeneration = { core, seat, runtime };
  if (path === undefined) {
    closeOutputLog(generation);
    return ok(undefined);
  }
  const opened = core.deps.outputLogs?.open(path, maxBytes);
  if (opened === undefined) {
    return err({ kind: "logRefused", reason: "this daemon writes no output logs" });
  }
  if (!opened.ok) {
    return err({ kind: "logRefused", reason: `${path} could not be opened: ${opened.error.reason}` });
  }
  closeOutputLog(generation);
  runtime.outputLog = opened.value;
  return ok(path);
}

/**
 * Ends the seat's process, running or exited, and spawns the seat again under its name, as `tmux respawn-pane -k`
 * restarts a pane: from its last spawn, changed only where `change` says. The new generation opens its own
 * episode, so it does not take over the last one's episode label.
 */
export async function respawnSeat(
  core: SeatCore,
  target: { readonly seat: SeatName; readonly change: RespawnChange },
): Promise<Result<SpawnedSeat, RespawnFailure>> {
  const { change } = target;
  // A renamed seat is respawned by either of its names (33-session-names.md section 5).
  const seat = seatKeyOf(core, target.seat);
  const runtime = core.runtimes.get(seat);
  if (runtime === undefined) {
    return seatGone(target.seat);
  }
  if (runtime.request?.isolation !== undefined || core.deps.isolation?.pending(seat) === true) {
    return err({ kind: "isolatedSeat", seat });
  }
  if (runtime.external !== undefined) {
    return err({ kind: "pipeSeat", seat });
  }
  if (runtime.request === undefined && change.argv === undefined) {
    return err({ kind: "noLastSpawn", seat });
  }
  const record = core.deps.registry.get(seat);
  if (record !== undefined && isLedByDaemon(core, record)) {
    return seatRunsDaemon(seat);
  }
  // A seat renamed while it ran starts again under the name it is called by (33-session-names.md section 5).
  const request = respawnRequest(seatNameOf(core, seat), runtime.request, change);
  if (!(await endGeneration(core, seat))) {
    return err({ kind: "stillEnding", seat });
  }
  return startSpawn(core, request);
}
