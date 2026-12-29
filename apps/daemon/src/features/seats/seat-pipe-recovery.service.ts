import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatCredentials } from "./seat-credentials.port.ts";
import type { ProcessSpawnFailure, ProcessSpec, SeatLauncher, SeatProcess } from "./seat-launcher.port.ts";
import type { PidControl } from "./seat-pipe.port.ts";
import type { PipeInputs } from "./seat-pipe-input.types.ts";
import type { KilledLaunches } from "./seat-pipe-killed.service.ts";
import type {
  PipeAdoption,
  PipeAdoptRefusal,
  PipeLaunch,
  PipePlan,
  PipeRecovery,
  PipeRefresh,
  PipeRegistration,
} from "./seat-pipe-launch.port.ts";
import { isLeaderThere } from "./seat-pipe-leader.service.ts";
import { type PipeProfileLookups, planOf } from "./seat-pipe-plan.service.ts";
import {
  type PipeState,
  type Running,
  type RunningLeader,
  reportReplaced,
} from "./seat-pipe-reports.service.ts";

/*
 * Startup crash recovery and re-registration for surviving pipe seats (`seat-pipes.service.ts`).
 */

interface RecoveryPipeDeps extends PipeProfileLookups {
  readonly membership: ContainmentMembership;
  readonly pids: PidControl;
  readonly credentials: Pick<SeatCredentials, "isFree">;
  readonly killed: KilledLaunches;
  readonly tokenDigestOf?: ((token: string) => string) | undefined;
  storedStartOf(adoption: PipeAdoption): string | undefined;
  onTokenRestored?(
    seat: SeatName,
    restored: { readonly token: string; readonly refresh?: PipeRefresh | undefined },
  ): void;
  onProcessReplaced(seat: SeatName, pid: number): void;
  onAdoptRefused(refusal: PipeAdoptRefusal): void;
}

function matchesHeldToken(
  running: Running,
  check: {
    readonly token: string;
    readonly deps: Pick<RecoveryPipeDeps, "credentials" | "tokenDigestOf">;
  },
): boolean {
  const { token, deps } = check;
  if (token.length === 0) {
    return false;
  }
  if (running.token === token) {
    return true;
  }
  return (
    running.token.length === 0 &&
    running.tokenDigest !== undefined &&
    deps.tokenDigestOf?.(token) === running.tokenDigest &&
    deps.credentials.isFree(running.plan.seat, token)
  );
}

function bindRecoveredToken(
  running: Running,
  bound: {
    readonly seat: SeatName;
    readonly token: string;
    readonly refresh?: PipeRefresh | undefined;
    readonly deps: Pick<RecoveryPipeDeps, "credentials" | "onTokenRestored">;
  },
): Result<void, string> {
  if (running.token.length > 0) {
    if (bound.refresh !== undefined) {
      bound.deps.onTokenRestored?.(bound.seat, { token: running.token, refresh: bound.refresh });
    }
    return ok();
  }
  if (!bound.deps.credentials.isFree(bound.seat, bound.token)) {
    return err("the token is held by another principal of this seatd");
  }
  running.token = bound.token;
  running.plan = { ...running.plan, token: bound.token };
  bound.deps.onTokenRestored?.(bound.seat, { token: bound.token, refresh: bound.refresh });
  return ok();
}

function heldFor(state: PipeState, deps: RecoveryPipeDeps, adoption: PipeAdoption): Running | undefined {
  const running = state.running.get(adoption.seat);
  if (
    running === undefined ||
    running.scope !== adoption.scope ||
    !matchesHeldToken(running, { token: adoption.token, deps })
  ) {
    return undefined;
  }
  return running;
}

async function againHeldPipe(
  state: PipeState,
  context: {
    readonly deps: RecoveryPipeDeps;
    readonly inputs: PipeInputs;
    readonly adoption: PipeRegistration;
    readonly refresh?: PipeRefresh | undefined;
  },
): Promise<Result<PipePlan, string>> {
  const { deps, inputs, adoption, refresh } = context;
  const { seat, token, pid, requester } = adoption;
  const running = heldFor(state, deps, adoption);
  if (running === undefined) {
    return err(`no process of pipe seat ${seat} runs under that token in that scope`);
  }
  if (running.token.length === 0 && !deps.credentials.isFree(seat, token)) {
    deps.onAdoptRefused({ requester, kind: "adoptInUse" });
    return err("the token is held by another principal of this seatd");
  }
  if (running.pid !== pid) {
    const isThere = await isLeaderThere(deps, { ...adoption, leaderStart: deps.storedStartOf(adoption) });
    if (!(deps.killed.isKilled(seat) || isThere)) {
      deps.onAdoptRefused({ requester, kind: "adoptNoScope" });
      return err(`process ${pid} does not run in ${adoption.scope ?? "this host"}`);
    }
  }
  const bound = bindRecoveredToken(running, { seat, token, refresh, deps });
  if (!bound.ok) {
    deps.onAdoptRefused({ requester, kind: "adoptInUse" });
    return bound;
  }
  if (adoption.connectionLost !== undefined) {
    running.reportConnection = adoption.connectionLost;
  }
  if (running.pid !== pid) {
    reportReplaced(
      state,
      { ...deps, inputs },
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
    inputs.clearedReplacing(seat, token);
  }
  return ok(running.plan);
}

async function isExactSurvivorRunning(
  deps: Pick<RecoveryPipeDeps, "membership" | "pids">,
  recovered: PipeRecovery,
  leaderStart: string | undefined,
): Promise<boolean> {
  if (leaderStart === undefined) {
    return false;
  }
  if ((await deps.pids.presenceOf({ pid: recovered.pid, start: leaderStart })) !== "alive") {
    return false;
  }
  if (recovered.scope === undefined) {
    return true;
  }
  return await isLeaderThere(deps, { ...recovered, leaderStart });
}

async function recoverRunningPipe(
  deps: RecoveryPipeDeps,
  options: {
    readonly recovered: PipeRecovery;
    startRunning(leader: RunningLeader & { readonly replacement?: number | undefined }): SeatProcess;
  },
): Promise<Result<PipeLaunch, string>> {
  const { recovered, startRunning } = options;
  const leaderStart = recovered.leaderStart ?? deps.storedStartOf({ ...recovered, token: "" });
  if (!(await isExactSurvivorRunning(deps, recovered, leaderStart))) {
    return err(`process ${recovered.pid} does not run in ${recovered.scope ?? "this host"}`);
  }
  const slot = Promise.withResolvers<PipePlan>();
  const launcher: SeatLauncher = {
    spawn: (spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> => {
      const plan = { ...planOf(deps, spec), token: "" };
      slot.resolve(plan);
      return Promise.resolve(
        ok(
          startRunning({
            seat: spec.owner.seat,
            pid: recovered.pid,
            scope: recovered.scope,
            plan,
            tokenDigest: recovered.tokenDigest,
            leaderStart,
            replacement: recovered.replacement,
          }),
        ),
      );
    },
  };
  if (recovered.scope === undefined) {
    return ok({
      external: { launcher, tokenDigest: recovered.tokenDigest },
      planned: slot.promise,
    });
  }
  const scope = { scope: recovered.scope, argvPrefix: [], env: {} };
  return ok({
    external: { launcher, scope, tokenDigest: recovered.tokenDigest },
    planned: slot.promise,
  });
}

export { againHeldPipe, bindRecoveredToken, heldFor, matchesHeldToken, recoverRunningPipe };
