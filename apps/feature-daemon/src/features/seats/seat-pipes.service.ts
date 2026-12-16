import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import type { PipeModelSwitch } from "@seatd/pipe-plan/model-switch";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatExit } from "./seat.types.ts";
import type { SeatCredentials } from "./seat-credentials.port.ts";
import type { ProcessSpawnFailure, ProcessSpec, SeatLauncher, SeatProcess } from "./seat-launcher.port.ts";
import type { PidControl } from "./seat-pipe.port.ts";
import { createPipeInputs, type PipeInputs } from "./seat-pipe-input.service.ts";
import type { PipeAdoption, PipeEvent, PipeLaunch, PipePlan, PipeReport } from "./seat-pipe-launch.port.ts";
import { isLeaderThere, type PipeLeader } from "./seat-pipe-leader.service.ts";
import { type RunningPipe, startPipeProcess } from "./seat-pipe-process.service.ts";
import { pipeSeatEnvOf } from "./spawn-env.policy.ts";

/*
 * Pipe seats (32-pipe-seats.md): seats whose caller starts and holds their process, while the daemon admits the
 * seat, prepares containment, tracks pid/exit, and relays pipe turns. What a launch is made of is in
 * `seat-pipe-launch.port.ts`.
 */

const PIPE_START_TIMEOUT_MS = 30_000;
const PIPE_LIVENESS_POLL_MS = 2000;
const PIPE_SCOPE_GRACE_MS = 30_000;

interface PipeLaunchesDeps {
  startedAtOf(seat: SeatName): number | undefined;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly membership: ContainmentMembership;
  readonly pids: PidControl | undefined;
  readonly credentials: Pick<SeatCredentials, "isFree">;
  readonly usageOf?: ((executable: AbsolutePath) => "turn" | undefined) | undefined;
  readonly modelSwitchOf?: ((executable: AbsolutePath) => PipeModelSwitch | undefined) | undefined;
  readonly modelSwitchesOf?:
    | ((executable: AbsolutePath) => readonly PipeModelSwitch[] | undefined)
    | undefined;
  readonly onProcessReplaced?: ((seat: SeatName, pid: number) => void) | undefined;
}

interface PipeLaunches {
  launch(): PipeLaunch;
  adopt(adoption: PipeAdoption): Promise<Result<PipeLaunch, string>>;
  /** Whether this daemon runs the seat's process in the scope and under the token `adoption` names: no launch. */
  holds(adoption: PipeAdoption): boolean;
  /**
   * Answers a registration again of a process `holds` names with its plan. A new pid, as after a switch while the
   * caller had no connection, is the program's once found in the seat's scope; refused otherwise, keeping the pid.
   */
  again(adoption: PipeAdoption): Promise<Result<PipePlan, string>>;
  report(seat: SeatName, sent: PipeReport): Result<void, string>;
  readonly inputs: PipeInputs;
}

/** A launch whose plan is out, waiting for its caller to report the process. */
interface Waiting {
  readonly plan: PipePlan;
  readonly timer: TimerId;
  settle(result: Result<SeatProcess, ProcessSpawnFailure>): void;
}

/** A process the machine runs, under the token its caller reports with. `key` tells this generation from a later one. */
interface Running {
  readonly token: string;
  /** The containment the seat's program runs in, which a replacement keeps. */
  readonly scope: ScopeName | undefined;
  /** The plan its caller was answered with, which a registration again is answered with too. */
  readonly plan: PipePlan;
  /** The program's pid now, which a replacement moves. */
  pid: number;
  readonly key: object;
  /** The watcher a replacement moves from the old leader to the new one. */
  readonly started: RunningPipe;
  finish(exit: SeatExit): void;
}

interface Pipes {
  readonly deps: PipeLaunchesDeps;
  readonly waiting: Map<SeatName, Waiting>;
  readonly running: Map<SeatName, Running>;
  onEnded?(seat: SeatName, token: string): void;
}

/** Holds the leader as the seat's process, and registers it under its seat and token so the reports reach it. */
function run(pipes: Pipes, leader: PipeLeader & { readonly plan: PipePlan }): SeatProcess {
  const key = {};
  const { token } = leader.plan;
  const timing = { livenessPollMs: PIPE_LIVENESS_POLL_MS, scopeGraceMs: PIPE_SCOPE_GRACE_MS };
  const started = startPipeProcess({ ...pipes.deps, ...timing }, leader, {
    onDisposed: (): void => {
      if (pipes.running.get(leader.seat)?.key === key) {
        pipes.running.delete(leader.seat);
      }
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
    finish: started.finish,
  });
  return started.process;
}

function planOf(pipes: Pipes, spec: ProcessSpec): PipePlan {
  const modelSwitches = pipes.deps.modelSwitchesOf?.(spec.executable);
  return {
    seat: spec.owner.seat,
    token: spec.owner.token,
    argv: [...(spec.scope?.argvPrefix ?? []), spec.executable, ...spec.args],
    env: pipeSeatEnvOf(spec.env, Object.keys(spec.scope?.env ?? {})),
    scope: spec.scope?.scope,
    pipeUsage: pipes.deps.usageOf?.(spec.executable),
    modelSwitch: pipes.deps.modelSwitchOf?.(spec.executable) ?? modelSwitches?.[0],
    ...(modelSwitches !== undefined && modelSwitches.length > 0 && { modelSwitches }),
  };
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
      const plan = planOf(pipes, spec);
      const reported = awaitReport(pipes, plan);
      slot.resolve(plan);
      return reported;
    },
  };
  return { external: { launcher }, planned: slot.promise };
}

/** The launch of a process its caller already runs: the spawn takes it at once, in the scope it runs in. */
async function adopt(pipes: Pipes, adoption: PipeAdoption): Promise<Result<PipeLaunch, string>> {
  if (!pipes.deps.credentials.isFree(adoption.seat, adoption.token)) {
    // A token the host, a role or another seat holds would be rebound to this seat, and its revoke would lock them out.
    return err("the token is held by another principal of this seatd");
  }
  if (!(await isLeaderThere(pipes.deps, adoption))) {
    return err(`process ${adoption.pid} does not run in ${adoption.scope ?? "this host"}`);
  }
  const slot = Promise.withResolvers<PipePlan>();
  const launcher: SeatLauncher = {
    spawn: (spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> => {
      const plan = planOf(pipes, spec);
      slot.resolve(plan);
      // It was found in its scope just now, so it is gone once it leaves it.
      const leader = { pid: adoption.pid, scope: adoption.scope, plan };
      return Promise.resolve(ok(run(pipes, { ...leader, seat: spec.owner.seat, isSeenInScope: true })));
    },
  };
  if (adoption.scope === undefined) {
    return ok({ external: { launcher, token: adoption.token }, planned: slot.promise });
  }
  // It runs already, so nothing wraps it and its scope's variables are the ones it started with.
  const scope = { scope: adoption.scope, argvPrefix: [], env: {} };
  return ok({ external: { launcher, scope, token: adoption.token }, planned: slot.promise });
}

function reportStart(
  pipes: Pipes,
  sent: { seat: SeatName; token: string; event: PipeEvent },
): Result<void, string> {
  const { seat, token, event } = sent;
  const waiting = pipes.waiting.get(seat);
  if (waiting === undefined || waiting.plan.token !== token) {
    return err(`no launch of pipe seat ${seat} waits for its process`);
  }
  pipes.waiting.delete(seat);
  pipes.deps.clock.clearTimer(waiting.timer);
  if (event.kind === "failed") {
    waiting.settle(err({ kind: "launchFailed", reason: event.reason }));
  } else if (event.kind === "started") {
    const { plan } = waiting;
    waiting.settle(ok(run(pipes, { seat, pid: event.pid, scope: plan.scope, plan, isSeenInScope: false })));
  }
  return ok();
}

/** Handles `replacing` and `replaced` for a running pipe seat (32-pipe-seats.md s2.1). */
function reportReplaced(
  pipes: Pipes,
  sent: { seat: SeatName; token: string; event: Extract<PipeEvent, { kind: "replacing" | "replaced" }> },
): Result<void, string> {
  const { seat, token, event } = sent;
  const running = pipes.running.get(seat);
  if (running === undefined || running.token !== token) {
    return err(`no process of pipe seat ${seat} runs under that token`);
  }
  if (event.kind === "replacing") {
    running.started.beginReplace();
    return ok();
  }
  pipes.deps.onProcessReplaced?.(seat, event.pid);
  running.pid = event.pid;
  running.started.replace({ seat, pid: event.pid, scope: running.scope, isSeenInScope: false });
  return ok();
}

function heldFor(pipes: Pipes, adoption: PipeAdoption): Running | undefined {
  const running = pipes.running.get(adoption.seat);
  if (running === undefined || running.token !== adoption.token || running.scope !== adoption.scope) {
    return undefined;
  }
  return running;
}

async function again(pipes: Pipes, adoption: PipeAdoption): Promise<Result<PipePlan, string>> {
  const { seat, token, pid } = adoption;
  const running = heldFor(pipes, adoption);
  if (running === undefined) {
    return err(`no process of pipe seat ${seat} runs under that token in that scope`);
  }
  if (running.pid !== pid) {
    if (!(await isLeaderThere(pipes.deps, adoption))) {
      return err(`process ${pid} does not run in ${adoption.scope ?? "this host"}`);
    }
    reportReplaced(pipes, { seat, token, event: { kind: "replaced", pid } });
  }
  return ok(running.plan);
}

function report(pipes: Pipes, sent: PipeReport & { readonly seat: SeatName }): Result<void, string> {
  const { seat, token, event } = sent;
  if (event.kind === "replacing" || event.kind === "replaced") {
    return reportReplaced(pipes, { seat, token, event });
  }
  if (event.kind !== "exited") {
    return reportStart(pipes, { seat, token, event });
  }
  const running = pipes.running.get(seat);
  if (running === undefined || running.token !== token) {
    return err(`no process of pipe seat ${seat} runs under that token`);
  }
  running.finish(event.exit);
  return ok();
}

function createPipeLaunches(deps: PipeLaunchesDeps): PipeLaunches {
  const pipes: Pipes = { deps, waiting: new Map(), running: new Map() };
  const inputs = createPipeInputs({
    clock: deps.clock,
    runningOf: (seat: SeatName) => {
      const running = pipes.running.get(seat);
      const startedAt = deps.startedAtOf(seat);
      if (running !== undefined && startedAt !== undefined) {
        return { token: running.token, startedAt };
      }
    },
  });
  pipes.onEnded = inputs.onSeatEnded;
  return {
    launch: () => launchNew(pipes),
    adopt: (adoption: PipeAdoption) => adopt(pipes, adoption),
    holds: (adoption: PipeAdoption) => heldFor(pipes, adoption) !== undefined,
    again: (adoption: PipeAdoption) => again(pipes, adoption),
    report: (seat: SeatName, sent: PipeReport) => report(pipes, { ...sent, seat }),
    inputs,
  };
}

export type { PipeLaunches, PipeLaunchesDeps };
export { createPipeLaunches, PIPE_LIVENESS_POLL_MS, PIPE_SCOPE_GRACE_MS, PIPE_START_TIMEOUT_MS };
