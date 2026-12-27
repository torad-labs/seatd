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
import type { PipeInputsDeps, PipeReplacements } from "./seat-pipe-input.types.ts";
import type { KilledLaunches } from "./seat-pipe-killed.service.ts";
import type {
  PipeAdoption,
  PipeAdoptRefusal,
  PipeLaunch,
  PipePlan,
  PipeRegistration,
  PipeReport,
} from "./seat-pipe-launch.port.ts";
import { isLeaderThere, type PipeLeader } from "./seat-pipe-leader.service.ts";
import { type PipeProfileLookups, planOf, switchesOf } from "./seat-pipe-plan.service.ts";
import { startPipeProcess } from "./seat-pipe-process.service.ts";
import {
  type PipeState,
  type Running,
  type RunningLeader,
  reportPipeEvent,
  reportReplaced,
} from "./seat-pipe-reports.service.ts";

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
  readonly pids: (PidControl & TreeStop) | undefined;
  readonly credentials: Pick<SeatCredentials, "isFree">;
  readonly killed: KilledLaunches;
  readonly onProcessReplaced?: ((seat: SeatName, pid: number) => void) | undefined;
  onAdoptRefused(refusal: PipeAdoptRefusal): void;
}

interface PipeLaunches {
  switchesOf(executable: AbsolutePath): NonNullable<PipePlan["modelSwitches"]>;
  launch(): PipeLaunch;
  adopt(registration: PipeRegistration): Promise<Result<PipeLaunch, string>>;
  /** Whether this daemon runs the seat's process in the scope and under the token `adoption` names: no launch. */
  holds(adoption: PipeAdoption): boolean;
  /**
   * Answers a registration again of a process `holds` names with its plan. A new pid, as after a switch while the
   * caller had no connection, is the program's once found in the seat's scope; refused otherwise, keeping the pid. A
   * killed seat takes it wherever it runs, and ends it.
   */
  again(registration: PipeRegistration): Promise<Result<PipePlan, string>>;
  report(seat: SeatName, sent: PipeReport): Result<void, string>;
  readonly inputs: PipeInputs;
}

interface Pipes extends PipeState {
  readonly deps: PipeLaunchesDeps;
  onEnded?(seat: SeatName, token: string): void;
  isLauncherPresent?(seat: SeatName): boolean;
  replacements?: PipeReplacements;
}

/** Holds the leader as the seat's process, and registers it under its seat and token so the reports reach it. */
function run(
  pipes: Pipes,
  leader: PipeLeader & {
    readonly plan: PipePlan;
    readonly reportConnection?: AbortSignal | undefined;
    readonly replacement?: number | undefined;
  },
): SeatProcess {
  const key = {};
  const { token } = leader.plan;
  const timing = {
    livenessPollMs: PIPE_LIVENESS_POLL_MS,
    isLauncherPresent: (seat: SeatName): boolean => pipes.isLauncherPresent?.(seat) === true,
    reportConnectionOf: (seat: SeatName): AbortSignal | undefined =>
      pipes.running.get(seat)?.reportConnection,
  };
  const started = startPipeProcess({ ...pipes.deps, ...timing }, leader, {
    onDisposed: (): void => {
      if (pipes.running.get(leader.seat)?.key === key) {
        pipes.running.delete(leader.seat);
      }
      pipes.deps.killed.released(leader.seat, { token, scope: leader.scope });
      pipes.onEnded?.(leader.seat, token);
    },
  });
  pipes.running.set(leader.seat, {
    token,
    scope: leader.scope,
    plan: leader.plan,
    pid: leader.pid,
    key,
    started,
    replacement: leader.replacement ?? 0,
    isReplacing: false,
    reportConnection: leader.reportConnection,
    finish: started.finish,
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

/** Whether the process a caller registers again runs as the seat's. */
function isRegisteredThere(pipes: Pipes, adoption: PipeAdoption): Promise<boolean> {
  return isLeaderThere(pipes.deps, { ...adoption, leaderStart: pipes.deps.storedStartOf(adoption) });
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
    // A token the host, a role or another seat holds would be rebound to this seat, and its revoke would lock them out.
    return err("the token is held by another principal of this seatd");
  }
  if (!(await isRegisteredThere(pipes, adoption))) {
    pipes.deps.onAdoptRefused({ requester, kind: "adoptNoScope" });
    return err(`process ${adoption.pid} does not run in ${adoption.scope ?? "this host"}`);
  }
  const slot = Promise.withResolvers<PipePlan>();
  const launcher: SeatLauncher = {
    spawn: (spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> => {
      const plan = planOf(pipes.deps, spec);
      slot.resolve(plan);
      const leader = { pid: adoption.pid, scope: adoption.scope, plan };
      if (adoption.replacement !== undefined && adoption.replacement > 0) {
        const { replacement, conversationSince } = adoption;
        pipes.replacements?.adopted(spec.owner.seat, adoption.token, { replacement, conversationSince });
      }
      return Promise.resolve(
        ok(
          run(pipes, {
            ...leader,
            leaderStart: pipes.deps.storedStartOf(adoption),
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
  // It runs already, so nothing wraps it and its scope's variables are the ones it started with.
  const scope = { scope: adoption.scope, argvPrefix: [], env: {} };
  return ok({ external: { launcher, scope, token: adoption.token }, planned: slot.promise });
}

function heldFor(pipes: Pipes, adoption: PipeAdoption): Running | undefined {
  const running = pipes.running.get(adoption.seat);
  if (running === undefined || running.token !== adoption.token || running.scope !== adoption.scope) {
    return undefined;
  }
  return running;
}

async function again(pipes: Pipes, adoption: PipeRegistration): Promise<Result<PipePlan, string>> {
  const { seat, token, pid, requester } = adoption;
  const running = heldFor(pipes, adoption);
  if (running === undefined) {
    return err(`no process of pipe seat ${seat} runs under that token in that scope`);
  }
  if (adoption.connectionLost !== undefined) {
    running.reportConnection = adoption.connectionLost;
  }
  if (running.pid !== pid) {
    // A kill ends the program wherever it runs, so where a killed seat's runs is not asked.
    if (!(pipes.deps.killed.isKilled(seat) || (await isRegisteredThere(pipes, adoption)))) {
      pipes.deps.onAdoptRefused({ requester, kind: "adoptNoScope" });
      return err(`process ${pid} does not run in ${adoption.scope ?? "this host"}`);
    }
    reportReplaced(
      pipes,
      { ...pipes.deps, ...(pipes.replacements !== undefined && { replacements: pipes.replacements }) },
      {
        seat,
        token,
        event: { kind: "replaced", pid, conversationSince: adoption.conversationSince },
        connectionLost: adoption.connectionLost,
        ...(adoption.replacement !== undefined && { replacement: adoption.replacement }),
        isAdoption: true,
      },
    );
  } else if (running.isReplacing) {
    running.isReplacing = false;
    running.started.cancelReplace();
    pipes.replacements?.cleared(seat, token);
  }
  return ok(running.plan);
}

function report(pipes: Pipes, sent: PipeReport & { readonly seat: SeatName }): Result<void, string> {
  return reportPipeEvent(
    pipes,
    {
      ...pipes.deps,
      ...(pipes.replacements !== undefined && { replacements: pipes.replacements }),
      startRunning: (leader: RunningLeader): SeatProcess => run(pipes, leader),
    },
    sent,
  );
}

function createPipeLaunches(deps: PipeLaunchesDeps): PipeLaunches {
  const pipes: Pipes = { deps, waiting: new Map(), running: new Map() };
  const inputs = createPipeInputs({
    generation: deps.pipeGeneration,
    quiesced: deps.quiesced,
    clock: deps.clock,
    runningOf: (seat: SeatName) => {
      const running = pipes.running.get(seat);
      const session = deps.sessionOf(seat);
      if (running !== undefined && session !== undefined) {
        return { token: running.token, session };
      }
    },
  });
  pipes.onEnded = inputs.onSeatEnded;
  pipes.isLauncherPresent = inputs.isLauncherPresent;
  pipes.replacements = {
    adopted: inputs.adoptedReplacing,
    began: inputs.beganReplacing,
    ended: inputs.endedReplacing,
    cleared: inputs.clearedReplacing,
  };
  return {
    switchesOf: (executable: AbsolutePath) => switchesOf(pipes.deps, executable),
    launch: () => launchNew(pipes),
    adopt: (registration: PipeRegistration) => adopt(pipes, registration),
    holds: (adoption: PipeAdoption) => heldFor(pipes, adoption) !== undefined,
    again: (registration: PipeRegistration) => again(pipes, registration),
    report: (seat: SeatName, sent: PipeReport) => report(pipes, { ...sent, seat }),
    inputs,
  };
}

export type { PipeLaunches, PipeLaunchesDeps };
export { createPipeLaunches, PIPE_LIVENESS_POLL_MS, PIPE_START_TIMEOUT_MS };
