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
import { UNTIL_IT_ENDS, untilEnded } from "./seat-end-wait.service.ts";
import type { SeatForegroundProcess } from "./seat-foreground.port.ts";
import { awaitSpawns, trackLaunch } from "./seat-launches.service.ts";
import { hasChangedScope } from "./seat-leader-life.service.ts";
import { seatKeyOf, seatNameOf } from "./seat-names.service.ts";
import { launchFactsOf } from "./seat-queries.service.ts";
import type { SeatLaunchFacts, SpawnedSeat, SpawnFailure } from "./seat-service-deps.port.ts";
import { spawnOnce } from "./seat-spawn.service.ts";
import { exitOf, pidOf, seatGone, seatRunsDaemon } from "./seat-state-view.policy.ts";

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

/**
 * Ends the seat's current generation, if it runs, and starts `request` once it has settled. seatd ended it for this
 * start, so the start waits as long as that takes: only a stop or the daemon's own end leaves the seat down.
 */
async function replaceGeneration(
  core: SeatCore,
  request: SpawnRequest,
  options: { readonly seat: SeatName; readonly stopped: AbortSignal },
): Promise<Result<SpawnedSeat, SpawnFailure>> {
  const { seat, stopped } = options;
  const runtime = core.runtimes.get(seat);
  if (core.deps.registry.get(seat)?.state.kind === "live" && runtime !== undefined) {
    dispatch({ core, seat, runtime }, { kind: "killRequested" });
  }
  const ended = await untilEnded(core, seat, {
    stopped,
    isStuckAwaited: true,
    deadline: UNTIL_IT_ENDS,
  });
  if (!ended.ok) {
    return ended;
  }
  return await spawnOnce(core, request, { stopped });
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
  /** The Claude Desktop session that started a pipe seat (docs/architecture.md section 3). */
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
  // A renamed seat is respawned by either of its names (docs/architecture.md section 5).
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
  // A seat renamed while it ran starts again under the name it is called by (docs/architecture.md section 5).
  const request = respawnRequest(seatNameOf(core, seat), runtime.request, change);
  await awaitSpawns(core, seat);
  return trackLaunch(core, {
    seat: request.seat,
    launch: (stopped: AbortSignal) => replaceGeneration(core, request, { seat, stopped }),
  });
}
