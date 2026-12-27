import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatExit } from "./seat.types.ts";
import type { ProcessSpawnFailure, SeatProcess } from "./seat-launcher.port.ts";
import type { PipeReplacements } from "./seat-pipe-input.types.ts";
import type { KilledLaunches } from "./seat-pipe-killed.service.ts";
import type { PipeEvent, PipePlan, PipeReport } from "./seat-pipe-launch.port.ts";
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
  /** The authenticated socket that last reported this leader live: lost with its launcher, or closed as idle. */
  reportConnection: AbortSignal | undefined;
  /** The replacement generation the launcher last reported. */
  replacement: number;
  /** A replacement of the program is under way, until its new pid is reported. */
  isReplacing: boolean;
  finish(exit: SeatExit): void;
}

interface PipeState {
  readonly waiting: Map<SeatName, Waiting>;
  readonly running: Map<SeatName, Running>;
}

type RunningLeader = PipeLeader & {
  readonly plan: PipePlan;
  readonly reportConnection?: AbortSignal | undefined;
};

interface ReportDeps {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly onProcessReplaced?: ((seat: SeatName, pid: number) => void) | undefined;
  readonly replacements?: PipeReplacements | undefined;
  readonly killed: KilledLaunches;
  startRunning(leader: RunningLeader): SeatProcess;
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

/** Handles `replacing` and `replaced` for a running pipe seat (docs/architecture.md s2.1). */
function reportReplacing(
  running: Running,
  deps: Pick<ReportDeps, "replacements">,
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
    deps.replacements?.cleared(seat, token);
  });
  deps.replacements?.began(seat, token, { replacement, keepsConversation });
  return ok();
}

function reportReplaced(
  state: PipeState,
  deps: Pick<ReportDeps, "killed" | "onProcessReplaced" | "replacements">,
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
  if (running === undefined || running.token !== token) {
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
    deps.replacements?.adopted(seat, token, { replacement, conversationSince });
  } else {
    deps.replacements?.ended(seat, token, { replacement, conversationSince });
  }
  running.pid = event.pid;
  if (sent.connectionLost !== undefined) {
    running.reportConnection = sent.connectionLost;
  }
  running.started.replace({ seat, pid: event.pid, scope: running.scope });
  // The seat's process is the new program by now, so a seat being killed ends that one.
  deps.onProcessReplaced?.(seat, event.pid);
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
  if (running === undefined || running.token !== token) {
    return err(`no process of pipe seat ${seat} runs under that token`);
  }
  running.finish(event.exit);
  return ok();
}

export type { PipeState, Running, RunningLeader, Waiting };
export { reportPipeEvent, reportReplaced };
