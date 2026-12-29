import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatCredentials } from "./seat-credentials.port.ts";
import type { ProcessSpawnFailure, ProcessSpec, SeatLauncher, SeatProcess } from "./seat-launcher.port.ts";
import type { PidControl, TreeStop } from "./seat-pipe.port.ts";
import { createPipeInputs, type PipeInputs } from "./seat-pipe-input.service.ts";
import type { PipeInputsDeps } from "./seat-pipe-input.types.ts";
import type { KilledLaunches } from "./seat-pipe-killed.service.ts";
import type {
  PipeAdoption,
  PipeAdoptRefusal,
  PipeLaunch,
  PipePlan,
  PipeRecovery,
  PipeRefresh,
  PipeRegistration,
  PipeReport,
} from "./seat-pipe-launch.port.ts";
import { isLeaderThere } from "./seat-pipe-leader.service.ts";
import { type PipeProfileLookups, planOf, switchesOf } from "./seat-pipe-plan.service.ts";
import { startPipeProcess } from "./seat-pipe-process.service.ts";
import { againHeldPipe, heldFor, recoverRunningPipe } from "./seat-pipe-recovery.service.ts";
import { type PipeState, type RunningLeader, reportPipeEvent } from "./seat-pipe-reports.service.ts";

/*
 * Pipe seats (docs/architecture.md): seats whose caller starts and holds their process, while the daemon admits the
 * seat, prepares containment, tracks pid/exit, and relays pipe turns. What a launch is made of is in
 * `seat-pipe-launch.port.ts`.
 */

const PIPE_START_TIMEOUT_MS = 30_000;
const PIPE_LIVENESS_POLL_MS = 2000;

interface PipeLaunchesDeps extends PipeProfileLookups, Pick<PipeInputsDeps, "quiesced"> {
  readonly pipeGeneration: string;
  /** The episode the seat's process began in, which its registrations again continue; undefined before one opens. */
  sessionOf(seat: SeatName): EpisodeId | undefined;
  /** The start the store has for the seat's process of this pid and scope; undefined where it has none. */
  storedStartOf(adoption: PipeAdoption): string | undefined;
  /** Whether the daemon is stopping, which waits for the seats it ends. */
  isDraining(): boolean;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly membership: ContainmentMembership;
  readonly pids: PidControl & TreeStop;
  readonly credentials: Pick<SeatCredentials, "isFree">;
  readonly killed: KilledLaunches;
  readonly tokenDigestOf?: ((token: string) => string) | undefined;
  onTokenRestored?(
    seat: SeatName,
    restored: { readonly token: string; readonly refresh?: PipeRefresh | undefined },
  ): void;
  onProcessReplaced(seat: SeatName, pid: number): void;
  onAdoptRefused(refusal: PipeAdoptRefusal): void;
}

interface PipeLaunches {
  switchesOf(executable: AbsolutePath): NonNullable<PipePlan["modelSwitches"]>;
  launch(): PipeLaunch;
  adopt(registration: PipeRegistration): Promise<Result<PipeLaunch, string>>;
  recover(recovered: PipeRecovery): Promise<Result<PipeLaunch, string>>;
  /** Whether this daemon runs the seat's process in the scope and under the token `adoption` names: no launch. */
  holds(adoption: PipeAdoption): boolean;
  /**
   * Answers a registration again of a process `holds` names with its plan. A new pid, as after a switch while the
   * caller had no connection, is the program's once found in the seat's scope; refused otherwise, keeping the pid. A
   * killed seat takes it wherever it runs, and ends it.
   */
  again(registration: PipeRegistration, refresh?: PipeRefresh): Promise<Result<PipePlan, string>>;
  report(seat: SeatName, sent: PipeReport): Result<void, string>;
  readonly inputs: PipeInputs;
}

interface Pipes extends PipeState {
  readonly deps: PipeLaunchesDeps;
  readonly inputs: PipeInputs;
}

/** Holds the leader as the seat's process, and registers it under its seat and token so the reports reach it. */
function run(
  pipes: Pipes,
  leader: RunningLeader & { readonly replacement?: number | undefined },
): SeatProcess {
  const { token } = leader.plan;
  const timing = {
    livenessPollMs: PIPE_LIVENESS_POLL_MS,
    isLauncherPresent: pipes.inputs.isLauncherPresent,
    reportConnectionOf: (seat: SeatName): AbortSignal | undefined =>
      pipes.running.get(seat)?.reportConnection,
    isAwaitingReconnect: (seat: SeatName): boolean => {
      const current = pipes.running.get(seat);
      return (
        current !== undefined &&
        current.token.length === 0 &&
        current.tokenDigest !== undefined &&
        current.reportConnection === undefined
      );
    },
  };
  const started = startPipeProcess({ ...pipes.deps, ...timing }, leader, {
    onDisposed: (): void => {
      const current = pipes.running.get(leader.seat);
      const activeToken = current?.token ?? token;
      if (current?.started === started) {
        pipes.running.delete(leader.seat);
      }
      pipes.deps.killed.released(leader.seat, {
        token: activeToken,
        tokenDigest: leader.tokenDigest,
        scope: leader.scope,
      });
      if (activeToken.length > 0) {
        pipes.inputs.onSeatEnded(leader.seat, activeToken);
      }
    },
  });
  pipes.running.set(leader.seat, {
    token,
    tokenDigest: leader.tokenDigest,
    scope: leader.scope,
    plan: leader.plan,
    pid: leader.pid,
    started,
    replacement: leader.replacement ?? 0,
    isReplacing: false,
    reportConnection: leader.reportConnection,
  });
  return started.process;
}

/** Waits for the caller's report of the process the plan starts, up to the start timeout. */
function awaitReport(pipes: Pipes, plan: PipePlan): Promise<Result<SeatProcess, ProcessSpawnFailure>> {
  const { clock, logger } = pipes.deps;
  const { seat } = plan;
  return new Promise((resolve) => {
    const timer = clock.setTimer(PIPE_START_TIMEOUT_MS, () => {
      if (pipes.waiting.get(seat)?.timer !== timer) {
        return;
      }
      pipes.waiting.delete(seat);
      logger.warn("a pipe seat's caller never reported its process", { seat });
      resolve(
        err({
          kind: "launchFailed",
          reason: `the caller did not report the process within ${PIPE_START_TIMEOUT_MS} ms`,
        }),
      );
    });
    pipes.waiting.set(seat, { plan, timer, settle: resolve });
  });
}

/** The launch of a new process: the plan goes to the caller, and the spawn waits for the caller's report. */
function launchNew(pipes: Pipes): PipeLaunch {
  const slot = Promise.withResolvers<PipePlan>();
  const launcher: SeatLauncher = {
    spawn: (spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> => {
      const { seat } = spec.owner;
      if (pipes.waiting.has(seat)) {
        return Promise.resolve(
          err({ kind: "launchFailed", reason: `a launch of pipe seat ${seat} already waits` }),
        );
      }
      const plan = planOf(pipes.deps, spec);
      const reported = awaitReport(pipes, plan);
      slot.resolve(plan);
      return reported;
    },
  };
  return { external: { launcher }, planned: slot.promise };
}

/** The launch of a process its caller already runs: the spawn takes it at once, in the scope it was started in. */
async function adopt(pipes: Pipes, adoption: PipeRegistration): Promise<Result<PipeLaunch, string>> {
  const { requester } = adoption;
  const killed = pipes.deps.killed.refusalOf(adoption);
  if (killed !== undefined) {
    pipes.deps.onAdoptRefused({ requester, kind: "adoptKilled" });
    return err(killed);
  }
  if (!pipes.deps.credentials.isFree(adoption.seat, adoption.token)) {
    pipes.deps.onAdoptRefused({ requester, kind: "adoptInUse" });
    return err("the token is held by another principal of this seatd");
  }
  const leaderStart = pipes.deps.storedStartOf(adoption);
  if (!(await isLeaderThere(pipes.deps, { ...adoption, leaderStart }))) {
    pipes.deps.onAdoptRefused({ requester, kind: "adoptNoScope" });
    return err(`process ${adoption.pid} does not run in ${adoption.scope ?? "this host"}`);
  }
  const slot = Promise.withResolvers<PipePlan>();
  const launcher: SeatLauncher = {
    spawn: (spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> => {
      const plan = planOf(pipes.deps, spec);
      slot.resolve(plan);
      if (adoption.replacement !== undefined && adoption.replacement > 0) {
        const { replacement, conversationSince } = adoption;
        pipes.inputs.adoptedReplacing(spec.owner.seat, adoption.token, { replacement, conversationSince });
      }
      return Promise.resolve(
        ok(
          run(pipes, {
            pid: adoption.pid,
            scope: adoption.scope,
            plan,
            leaderStart,
            seat: spec.owner.seat,
            reportConnection: adoption.connectionLost,
            replacement: adoption.replacement,
          }),
        ),
      );
    },
  };
  if (adoption.scope === undefined) {
    return ok({ external: { launcher, token: adoption.token }, planned: slot.promise });
  }
  const scope = { scope: adoption.scope, argvPrefix: [], env: {} };
  return ok({ external: { launcher, scope, token: adoption.token }, planned: slot.promise });
}

function report(pipes: Pipes, sent: PipeReport & { readonly seat: SeatName }): Result<void, string> {
  return reportPipeEvent(
    pipes,
    {
      ...pipes.deps,
      inputs: pipes.inputs,
      startRunning: (leader: RunningLeader): SeatProcess => run(pipes, leader),
    },
    sent,
  );
}

function createPipeLaunches(deps: PipeLaunchesDeps): PipeLaunches {
  const running: PipeState["running"] = new Map();
  const inputs = createPipeInputs({
    generation: deps.pipeGeneration,
    quiesced: deps.quiesced,
    clock: deps.clock,
    runningOf: (seat: SeatName) => {
      const token = running.get(seat)?.token;
      const session = deps.sessionOf(seat);
      if (token !== undefined && token.length > 0 && session !== undefined) {
        return { token, session };
      }
    },
  });
  const pipes: Pipes = { deps, inputs, waiting: new Map(), running };
  return {
    switchesOf: (executable: AbsolutePath) => switchesOf(pipes.deps, executable),
    launch: () => launchNew(pipes),
    adopt: (registration: PipeRegistration) => adopt(pipes, registration),
    recover: (recovered: PipeRecovery) =>
      recoverRunningPipe(pipes.deps, {
        recovered,
        startRunning: (leader: RunningLeader & { readonly replacement?: number | undefined }): SeatProcess =>
          run(pipes, leader),
      }),
    holds: (adoption: PipeAdoption) => heldFor(pipes, pipes.deps, adoption) !== undefined,
    again: (adoption: PipeRegistration, refresh?: PipeRefresh) =>
      againHeldPipe(pipes, { deps: pipes.deps, inputs: pipes.inputs, adoption, refresh }),
    report: (seat: SeatName, sent: PipeReport) => report(pipes, { ...sent, seat }),
    inputs,
  };
}

export type { PipeLaunches, PipeLaunchesDeps };
export { createPipeLaunches, PIPE_LIVENESS_POLL_MS, PIPE_START_TIMEOUT_MS };
