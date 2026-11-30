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
import type { ExternalLaunch, PidControl } from "./seat-pipe.port.ts";
import { createPipeInputs, type PipeInputs } from "./seat-pipe-input.service.ts";
import { isLeaderThere, type PipeLeader } from "./seat-pipe-leader.service.ts";
import { type RunningPipe, startPipeProcess } from "./seat-pipe-process.service.ts";
import { pipeSeatEnvOf } from "./spawn-env.policy.ts";

/*
 * Pipe seats (32-pipe-seats.md): seats whose caller starts and holds their process, while the daemon admits the
 * seat, prepares containment, tracks pid/exit, and relays pipe turns.
 */

const PIPE_START_TIMEOUT_MS = 30_000;
const PIPE_LIVENESS_POLL_MS = 2000;
const PIPE_SCOPE_GRACE_MS = 30_000;

/** The launch a caller is answered with: the argv it runs, scope wrapper first, and the variables it sets. */
interface PipePlan {
  readonly seat: SeatName;
  readonly token: string;
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly scope: ScopeName | undefined;
  /** The model switch the program's profile names (32-pipe-seats.md section 2.1); absent, the caller relays only. */
  readonly modelSwitch: PipeModelSwitch | undefined;
  /** All configured model switches for this program (multi-provider switching: Gemini, Codex, etc.). */
  readonly modelSwitches?: readonly PipeModelSwitch[] | undefined;
}

/** One pipe launch: what the seat service spawns through, and the plan it settles with once the spawn reaches it. */
interface PipeLaunch {
  readonly external: ExternalLaunch;
  /** Settles with the plan once the seat is admitted and its scope prepared; never, when the spawn is refused first. */
  readonly planned: Promise<PipePlan>;
}

/** A running process its caller registers again: its seat, its pid, the scope it runs in, and the token it carries. */
interface PipeAdoption {
  readonly seat: SeatName;
  readonly pid: number;
  readonly scope: ScopeName | undefined;
  readonly token: string;
}

/** A report from a pipe seat's caller: the token the seat was planned with, and what became of its process. */
interface PipeReport {
  readonly token: string;
  readonly event: PipeEvent;
}

type PipeEvent =
  | { readonly kind: "started"; readonly pid: number }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "exited"; readonly exit: SeatExit }
  /** The caller is swapping the model's program under the seat; the old leader's absence is not the seat's exit. */
  | { readonly kind: "replacing" }
  /** The program now running under the seat, by its pid. */
  | { readonly kind: "replaced"; readonly pid: number };

interface PipeLaunchesDeps {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly membership: ContainmentMembership;
  readonly pids: PidControl | undefined;
  readonly credentials: Pick<SeatCredentials, "isFree">;
  readonly modelSwitchOf?: ((executable: AbsolutePath) => PipeModelSwitch | undefined) | undefined;
  readonly modelSwitchesOf?:
    | ((executable: AbsolutePath) => readonly PipeModelSwitch[] | undefined)
    | undefined;
  readonly onProcessReplaced?: ((seat: SeatName, pid: number) => void) | undefined;
}

interface PipeLaunches {
  launch(): PipeLaunch;
  adopt(adoption: PipeAdoption): Promise<Result<PipeLaunch, string>>;
  report(seat: SeatName, sent: PipeReport): Result<void, string>;
  readonly inputs: PipeInputs;
}

/** A launch whose plan is out, waiting for its caller to report the process. */
interface Waiting {
  readonly token: string;
  readonly scope: ScopeName | undefined;
  readonly timer: TimerId;
  settle(result: Result<SeatProcess, ProcessSpawnFailure>): void;
}

/** A process the machine runs, under the token its caller reports with. `key` tells this generation from a later one. */
interface Running {
  readonly token: string;
  /** The containment the seat's program runs in, which a replacement keeps. */
  readonly scope: ScopeName | undefined;
  /** When its caller reported it started, on the wall clock records use. */
  readonly startedAt: number;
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
function run(pipes: Pipes, leader: PipeLeader & { readonly token: string }): SeatProcess {
  const key = {};
  const timing = { livenessPollMs: PIPE_LIVENESS_POLL_MS, scopeGraceMs: PIPE_SCOPE_GRACE_MS };
  const started = startPipeProcess({ ...pipes.deps, ...timing }, leader, {
    onDisposed: (): void => {
      if (pipes.running.get(leader.seat)?.key === key) {
        pipes.running.delete(leader.seat);
      }
      pipes.onEnded?.(leader.seat, leader.token);
    },
  });
  pipes.running.set(leader.seat, {
    token: leader.token,
    scope: leader.scope,
    startedAt: pipes.deps.clock.now(),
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
    modelSwitch: pipes.deps.modelSwitchOf?.(spec.executable) ?? modelSwitches?.[0],
    ...(modelSwitches !== undefined && modelSwitches.length > 0 && { modelSwitches }),
  };
}

/** A promise and the function that settles it, for a plan the spawn hands over in a later turn. */
function planSlot(): { readonly planned: Promise<PipePlan>; resolve(plan: PipePlan): void } {
  let resolve: (plan: PipePlan) => void = () => undefined;
  const planned = new Promise<PipePlan>((settle) => {
    resolve = settle;
  });
  return { planned, resolve };
}

/** Waits for the caller's report of the process the plan starts, up to the start timeout. */
function awaitReport(pipes: Pipes, spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> {
  const { clock, logger } = pipes.deps;
  const { seat, token } = spec.owner;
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
    pipes.waiting.set(seat, { token, scope: spec.scope?.scope, timer, settle: resolve });
  });
}

/** The launch of a new process: the plan goes to the caller, and the spawn waits for the caller's report. */
function launchNew(pipes: Pipes): PipeLaunch {
  const slot = planSlot();
  const launcher: SeatLauncher = {
    spawn: (spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> => {
      const { seat } = spec.owner;
      if (pipes.waiting.has(seat)) {
        return Promise.resolve(
          err({ kind: "launchFailed", reason: `a launch of pipe seat ${seat} already waits` }),
        );
      }
      const reported = awaitReport(pipes, spec);
      slot.resolve(planOf(pipes, spec));
      return reported;
    },
  };
  return { external: { launcher }, planned: slot.planned };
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
  const slot = planSlot();
  const launcher: SeatLauncher = {
    spawn: (spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> => {
      slot.resolve(planOf(pipes, spec));
      // It was found in its scope just now, so it is gone once it leaves it.
      const leader = { pid: adoption.pid, scope: adoption.scope, token: adoption.token };
      return Promise.resolve(ok(run(pipes, { ...leader, seat: spec.owner.seat, isSeenInScope: true })));
    },
  };
  if (adoption.scope === undefined) {
    return ok({ external: { launcher, token: adoption.token }, planned: slot.planned });
  }
  // It runs already, so nothing wraps it and its scope's variables are the ones it started with.
  const scope = { scope: adoption.scope, argvPrefix: [], env: {} };
  return ok({ external: { launcher, scope, token: adoption.token }, planned: slot.planned });
}

function reportStart(
  pipes: Pipes,
  sent: { seat: SeatName; token: string; event: PipeEvent },
): Result<void, string> {
  const { seat, token, event } = sent;
  const waiting = pipes.waiting.get(seat);
  if (waiting === undefined || waiting.token !== token) {
    return err(`no launch of pipe seat ${seat} waits for its process`);
  }
  pipes.waiting.delete(seat);
  pipes.deps.clock.clearTimer(waiting.timer);
  if (event.kind === "failed") {
    waiting.settle(err({ kind: "launchFailed", reason: event.reason }));
  } else if (event.kind === "started") {
    const leader = { seat, pid: event.pid, scope: waiting.scope, token, isSeenInScope: false };
    waiting.settle(ok(run(pipes, leader)));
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
  running.started.replace({ seat, pid: event.pid, scope: running.scope, isSeenInScope: false });
  return ok();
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
    runningOf: (seat: SeatName) => pipes.running.get(seat),
  });
  pipes.onEnded = inputs.onSeatEnded;
  return {
    launch: () => launchNew(pipes),
    adopt: (adoption: PipeAdoption) => adopt(pipes, adoption),
    report: (seat: SeatName, sent: PipeReport) => report(pipes, { ...sent, seat }),
    inputs,
  };
}

export type { PipeAdoption, PipeEvent, PipeLaunch, PipeLaunches, PipeLaunchesDeps, PipePlan, PipeReport };
export { createPipeLaunches, PIPE_LIVENESS_POLL_MS, PIPE_SCOPE_GRACE_MS, PIPE_START_TIMEOUT_MS };
