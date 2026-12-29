import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatCredentials } from "./seat-credentials.port.ts";
import type { ProcessSpawnFailure, SeatProcess } from "./seat-launcher.port.ts";
import type { PipeInputs } from "./seat-pipe-input.types.ts";
import type { KilledLaunches } from "./seat-pipe-killed.service.ts";
import type { PipeEvent, PipePlan, PipeRefresh, PipeReport } from "./seat-pipe-launch.port.ts";
import type { PipeLeader } from "./seat-pipe-leader.service.ts";
import type { RunningPipe } from "./seat-pipe-process.service.ts";

/*
 * State and report handling for waiting and running pipe seats (`seat-pipes.service.ts`).
 */

/** A launch whose plan is out, waiting for its caller to report the process. */
interface Waiting {
  readonly plan: PipePlan;
  readonly timer: TimerId;
  settle(result: Result<SeatProcess, ProcessSpawnFailure>): void;
}

/** A process the machine runs, under the token its caller reports with (or its token digest before reconnect). */
interface Running {
  token: string;
  readonly tokenDigest?: string | undefined;
  /** The containment the seat's program runs in, which a replacement keeps. */
  readonly scope: ScopeName | undefined;
  /** The plan its caller was answered with, which a registration again is answered with too. */
  plan: PipePlan;
  /** The program's pid now, which a replacement moves. */
  pid: number;
  /** The watcher a replacement moves from the old leader to the new one. Each run has its own, which tells it apart. */
  readonly started: RunningPipe;
  /** The authenticated socket that last reported this leader live: lost with its launcher, or closed as idle. */
  reportConnection: AbortSignal | undefined;
  /** The replacement generation the launcher last reported. */
  replacement: number;
  /** A replacement of the program is under way, until its new pid is reported. */
  isReplacing: boolean;
}

interface PipeState {
  readonly waiting: Map<SeatName, Waiting>;
  readonly running: Map<SeatName, Running>;
}

type RunningLeader = PipeLeader & {
  readonly plan: PipePlan;
  readonly tokenDigest?: string | undefined;
  readonly reportConnection?: AbortSignal | undefined;
};

interface ReportDeps {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly inputs: Pick<
    PipeInputs,
    "adoptedReplacing" | "beganReplacing" | "endedReplacing" | "clearedReplacing"
  >;
  readonly killed: KilledLaunches;
  readonly credentials?: Pick<SeatCredentials, "isFree"> | undefined;
  readonly tokenDigestOf?: ((token: string) => string) | undefined;
  onTokenRestored?(
    seat: SeatName,
    restored: { readonly token: string; readonly refresh?: PipeRefresh | undefined },
  ): void;
  onProcessReplaced(seat: SeatName, pid: number): void;
  startRunning(leader: RunningLeader): SeatProcess;
}

function bindReportedToken(
  running: Running | undefined,
  sent: {
    readonly seat: SeatName;
    readonly token: string;
    readonly deps: Pick<ReportDeps, "credentials" | "tokenDigestOf" | "onTokenRestored">;
  },
): running is Running {
  if (running === undefined || sent.token.length === 0) {
    return false;
  }
  if (running.token === sent.token) {
    return true;
  }
  if (
    running.token.length > 0 ||
    running.tokenDigest === undefined ||
    sent.deps.tokenDigestOf?.(sent.token) !== running.tokenDigest ||
    sent.deps.credentials?.isFree(sent.seat, sent.token) === false
  ) {
    return false;
  }
  running.token = sent.token;
  running.plan = { ...running.plan, token: sent.token };
  sent.deps.onTokenRestored?.(sent.seat, { token: sent.token });
  return true;
}

function reportStart(
  state: PipeState,
  deps: ReportDeps,
  sent: {
    readonly seat: SeatName;
    readonly token: string;
    readonly event: PipeEvent;
    readonly connectionLost?: AbortSignal | undefined;
  },
): Result<void, string> {
  const { seat, token, event } = sent;
  const waiting = state.waiting.get(seat);
  if (waiting === undefined || waiting.plan.token !== token) {
    return err(`no launch of pipe seat ${seat} waits for its process`);
  }
  state.waiting.delete(seat);
  deps.clock.clearTimer(waiting.timer);
  if (event.kind === "failed") {
    waiting.settle(err({ kind: "launchFailed", reason: event.reason }));
  } else if (event.kind === "started") {
    const { plan } = waiting;
    waiting.settle(
      ok(
        deps.startRunning({
          seat,
          pid: event.pid,
          scope: plan.scope,
          plan,
          reportConnection: sent.connectionLost,
        }),
      ),
    );
  }
  return ok();
}

/** Handles `replacing` and `replaced` for a running pipe seat (docs/architecture.md). */
function reportReplacing(
  running: Running,
  deps: Pick<ReportDeps, "inputs">,
  sent: {
    readonly seat: SeatName;
    readonly token: string;
    readonly replacement?: number | undefined;
    readonly keepsConversation?: true | undefined;
  },
): Result<void, string> {
  const { seat, token, replacement, keepsConversation } = sent;
  if (replacement !== undefined && replacement < running.replacement) {
    return ok();
  }
  running.replacement = replacement ?? running.replacement + 1;
  running.isReplacing = true;
  running.started.beginReplace((): void => {
    running.isReplacing = false;
    deps.inputs.clearedReplacing(seat, token);
  });
  deps.inputs.beganReplacing(seat, token, { replacement, keepsConversation });
  return ok();
}

function reportReplaced(
  state: PipeState,
  deps: Pick<
    ReportDeps,
    "killed" | "onProcessReplaced" | "inputs" | "credentials" | "tokenDigestOf" | "onTokenRestored"
  >,
  sent: {
    readonly seat: SeatName;
    readonly token: string;
    readonly event: Extract<PipeEvent, { kind: "replacing" | "replaced" }>;
    readonly replacement?: number | undefined;
    readonly connectionLost?: AbortSignal | undefined;
    /** The caller registered a new process under the seat: adopt it rather than finish a replacement's restore. */
    readonly isAdoption?: true | undefined;
  },
): Result<void, string> {
  const { seat, token, event, replacement } = sent;
  const running = state.running.get(seat);
  if (!bindReportedToken(running, { seat, token, deps })) {
    const unknown = `no process of pipe seat ${seat} runs under that token`;
    if (event.kind === "replacing") {
      return err(unknown);
    }
    return err(deps.killed.refusalOf({ seat, token, pid: event.pid }) ?? unknown);
  }
  if (event.kind === "replacing") {
    return reportReplacing(running, deps, {
      seat,
      token,
      replacement,
      keepsConversation: event.keepsConversation,
    });
  }
  if (replacement !== undefined && replacement < running.replacement) {
    return ok();
  }
  if (replacement !== undefined && replacement > running.replacement) {
    running.replacement = replacement;
  }
  running.isReplacing = false;
  const { conversationSince } = event;
  if (sent.isAdoption === true) {
    deps.inputs.adoptedReplacing(seat, token, { replacement, conversationSince });
  } else {
    deps.inputs.endedReplacing(seat, token, { replacement, conversationSince });
  }
  running.pid = event.pid;
  if (sent.connectionLost !== undefined) {
    running.reportConnection = sent.connectionLost;
  }
  running.started.replace({ seat, pid: event.pid, scope: running.scope });
  // The seat's process is the new program by now, so a seat being killed ends that one.
  deps.onProcessReplaced(seat, event.pid);
  return ok();
}

function reportPipeEvent(
  state: PipeState,
  deps: ReportDeps,
  sent: PipeReport & { readonly seat: SeatName },
): Result<void, string> {
  const { seat, token, event, connectionLost } = sent;
  if (event.kind === "replacing" || event.kind === "replaced") {
    return reportReplaced(state, deps, {
      seat,
      token,
      event,
      ...(sent.replacement !== undefined && { replacement: sent.replacement }),
      connectionLost,
    });
  }
  if (event.kind !== "exited") {
    return reportStart(state, deps, { seat, token, event, connectionLost });
  }
  const running = state.running.get(seat);
  if (!bindReportedToken(running, { seat, token, deps })) {
    return err(`no process of pipe seat ${seat} runs under that token`);
  }
  if (connectionLost !== undefined) {
    running.reportConnection = connectionLost;
  }
  running.started.finish(event.exit);
  return ok();
}

export type { PipeState, Running, RunningLeader, Waiting };
export { reportPipeEvent, reportReplaced };
