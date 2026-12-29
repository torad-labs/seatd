import type { HostService } from "@seatd/host/host-service.port";
import type { Logger } from "#kernel/logger.port.ts";
import { type DaemonEffect, SHUTDOWN_DEADLINE_MS } from "./daemon.types.ts";
import type { DaemonCore } from "./daemon-core.types.ts";
import {
  createDaemonHeartbeat,
  type DaemonHeartbeat,
  type DaemonHeartbeatDeps,
} from "./daemon-heartbeat.service.ts";
import { createDaemonLease, type DaemonLease, type DaemonLeaseDeps } from "./daemon-lease.service.ts";
import { createDaemonRuns, type DaemonRuns, type DaemonRunsDeps } from "./daemon-runs.service.ts";
import type { EmergencyStop } from "./emergency-stop.port.ts";
import { createForceDeadline, type ForceDeadline } from "./force-deadline.service.ts";
import type { ForeignScopes } from "./foreign-scopes.port.ts";
import type { HostTokenWriter } from "./host-token.port.ts";
import { createMainLoopWatch, type MainLoopWatch } from "./main-loop-watch.service.ts";

type EffectOf<Kind extends DaemonEffect["kind"]> = Extract<DaemonEffect, { readonly kind: Kind }>;

type ExitCode = EffectOf<"exit">["code"];

/** The two effects that await: the server's close and the lease's release. */
type AwaitingEffect = EffectOf<"closeServer" | "releaseLease">;

/** The start chain's steps, and the heartbeat and the service manager's notices. */
type StartAndNotifyEffect = EffectOf<
  | "scanForeignScopes"
  | "takeLease"
  | "recover"
  | "writeHostToken"
  | "notifyReady"
  | "resumeDrainedSeats"
  | "startHeartbeat"
  | "stopHeartbeat"
  | "notifyStopping"
>;

/** What serving, the drain and the exit do. */
type DrainAndExitEffect = Exclude<DaemonEffect, AwaitingEffect | StartAndNotifyEffect>;

interface EffectState {
  hasExited: boolean;
}

interface EffectContext {
  readonly deps: DaemonEffectsDeps;
  readonly core: DaemonCore;
  readonly heartbeat: DaemonHeartbeat;
  /** Runs while the heartbeat does, and says in the log when the main loop ran late. */
  readonly watch: MainLoopWatch;
  readonly lease: DaemonLease;
  readonly runs: DaemonRuns;
  readonly exit: PromiseWithResolvers<ExitCode>;
  readonly force: ForceDeadline;
  readonly state: EffectState;
}

function scanForeignScopes(context: EffectContext): void {
  const { deps, core } = context;
  core.inBackground(
    deps.foreignScopes.scan().then(() => {
      core.dispatch({ kind: "foreignScopesScanned" });
    }),
  );
}

/**
 * A client token, the host's or a role's, that cannot be written ends the start with exit 1, as
 * a host token does in `Main.kt:1337-1341`.
 */
function writeHostToken(context: EffectContext): void {
  const written = context.deps.hostToken.write();
  if (!written.ok) {
    throw new Error(`client token not written: ${written.error.reason}`);
  }
  context.deps.server.startPrograms?.();
  context.core.dispatch({ kind: "hostTokenWritten" });
}

/**
 * The exit resolves the run and leaves the force deadline armed: the root's disposal that follows is under it, so a
 * step that never finishes cannot keep a stopped daemon alive. An exit with none armed (a signal before the drain, a
 * refused lease, a crash) arms it here.
 */
function exit(context: EffectContext, code: ExitCode): void {
  const { deps, heartbeat, watch, state } = context;
  if (state.hasExited) {
    return;
  }
  state.hasExited = true;
  heartbeat.stop();
  watch.stop();
  context.force.arm(SHUTDOWN_DEADLINE_MS);
  deps.logger.info("daemon exiting", { code });
  context.exit.resolve(code);
}

function executeStartAndNotify(context: EffectContext, effect: StartAndNotifyEffect): void {
  const { deps, core, heartbeat, lease } = context;
  switch (effect.kind) {
    case "scanForeignScopes":
      scanForeignScopes(context);
      return;
    case "takeLease":
      core.inBackground(lease.takeAndListen());
      return;
    case "recover":
      core.inBackground(context.runs.recover());
      return;
    case "writeHostToken":
      writeHostToken(context);
      return;
    case "notifyReady":
      deps.onReady?.();
      heartbeat.notifyReady();
      return;
    case "resumeDrainedSeats":
      context.runs.resumeDrainedSeats();
      return;
    case "startHeartbeat":
      context.watch.start();
      core.inBackground(heartbeat.start());
      return;
    case "stopHeartbeat":
      heartbeat.stop();
      context.watch.stop();
      return;
    case "notifyStopping":
      core.inBackground(stoppingTold(deps));
      return;
    default: {
      const unreachable: never = effect;
      throw new Error(`unknown daemon effect ${JSON.stringify(unreachable)}`);
    }
  }
}

function executeDrainAndExit(context: EffectContext, effect: DrainAndExitEffect): void {
  const { deps } = context;
  switch (effect.kind) {
    case "refuseVerbs":
      deps.server.refuseVerbs();
      return;
    case "awaitInFlight":
      deps.inFlight.awaitInFlight(effect.deadlineMs);
      return;
    case "closeAdmission":
      deps.server.closeAdmission();
      return;
    case "armForceDeadline":
      context.force.arm(effect.deadlineMs);
      return;
    case "drainSeats":
      context.runs.drainSeats(effect.deadlineMs);
      return;
    case "markGraceful":
      context.runs.markGraceful();
      return;
    case "stampLiveSeats":
      deps.emergency.stampLiveSeats(effect.reason);
      return;
    case "killAllSeats":
      deps.emergency.killAllSeats();
      return;
    case "exit":
      exit(context, effect.code);
      return;
    case "rejected":
      deps.logger.info("lifecycle event ignored", { event: effect.event, state: effect.state });
      return;
    default: {
      const unreachable: never = effect;
      throw new Error(`unknown daemon effect ${JSON.stringify(unreachable)}`);
    }
  }
}

async function execute(context: EffectContext, effect: DaemonEffect): Promise<void> {
  switch (effect.kind) {
    case "closeServer":
      // The graceful mark is already written, so a close that fails does not crash the daemon: it
      // is logged and the lease is still released, as in `Main.kt:137-144`.
      try {
        await context.deps.server.close();
      } catch (error) {
        context.deps.logger.error("server close failed during graceful shutdown", { error });
      }
      return;
    case "releaseLease":
      await context.lease.release();
      if (context.core.state().kind === "finalizing") {
        context.core.dispatch({ kind: "finalized" });
      }
      return;
    case "scanForeignScopes":
    case "takeLease":
    case "recover":
    case "writeHostToken":
    case "notifyReady":
    case "resumeDrainedSeats":
    case "startHeartbeat":
    case "stopHeartbeat":
    case "notifyStopping":
      executeStartAndNotify(context, effect);
      return;
    default:
      executeDrainAndExit(context, effect);
  }
}

async function runEffects(context: EffectContext, effects: readonly DaemonEffect[]): Promise<void> {
  for (const effect of effects) {
    if (context.state.hasExited) {
      return;
    }
    try {
      await execute(context, effect);
    } catch (error) {
      // The rest of the list still runs: the machine chose those effects, and an exit among them
      // must not be lost to an earlier failure. The crash's own effects run beside this list.
      context.core.crash(error);
    }
  }
}

/** What the effects need from the daemon service's own ports and configuration. */

/** Tells the service manager the stop is a shutdown. Best effort: a failure is logged, and the stop goes on. */
async function stoppingTold(deps: {
  readonly notifier: HostService;
  readonly logger: Logger;
}): Promise<void> {
  const told = await deps.notifier.stopping();
  if (!told.ok) {
    deps.logger.warn("the service manager was not told the daemon is stopping", {
      reason: told.error.reason,
    });
  }
}

export interface DaemonEffectsDeps extends DaemonHeartbeatDeps, DaemonLeaseDeps, DaemonRunsDeps {
  onReady?(): void;
  readonly foreignScopes: ForeignScopes;
  readonly emergency: EmergencyStop;
  readonly hostToken: HostTokenWriter;
  readonly inFlight: InFlightGate;
  readonly config: DaemonLeaseDeps["config"] & { readonly pid: number };
}

/** Waits for the verbs in flight when the `awaitInFlight` effect runs. */
export interface InFlightGate {
  awaitInFlight(deadlineMs: number): void;
}

/**
 * Carries out the lifecycle machine's effects through the ports. Each transition's effects run in
 * the order the machine gave them. An effect whose result is an event starts its work and feeds the
 * event back when the work ends. Effect lists do not wait for one another, so neither a slow drain
 * nor a server that never closes holds up the force deadline. Nothing runs after the exit.
 */
export interface DaemonEffects {
  run(effects: readonly DaemonEffect[]): Promise<void>;
  /** Resolves with the exit code once the `exit` effect has run. */
  readonly exited: Promise<ExitCode>;
  /** The one force deadline, which outlives the run. */
  readonly force: ForceDeadline;
}

export function createDaemonEffects(deps: DaemonEffectsDeps, core: DaemonCore): DaemonEffects {
  const exited = Promise.withResolvers<ExitCode>();
  const context: EffectContext = {
    deps,
    core,
    exit: exited,
    force: createForceDeadline(deps, () => core.dispatch({ kind: "forceDeadline" })),
    heartbeat: createDaemonHeartbeat(deps, core),
    watch: createMainLoopWatch(deps),
    lease: createDaemonLease(deps, core),
    runs: createDaemonRuns(deps, core),
    state: { hasExited: false },
  };

  return {
    exited: exited.promise,
    force: context.force,
    run(effects: readonly DaemonEffect[]): Promise<void> {
      return runEffects(context, effects);
    },
  };
}
