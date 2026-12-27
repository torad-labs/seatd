import type { ProcessFacts } from "@seatd/host/process-facts.port";
import {
  ISOLATED_SCOPE_VARIABLE,
  launchVariablesOf,
  SCOPE_VARIABLE,
  SCOPE_VARIABLES,
} from "@seatd/host/scope-variables";
import { userPlacements } from "@seatd/host/session-membership";
import type { PidControl } from "#features/seats/seat-pipe.port.ts";
import type {
  ContainmentCapabilities,
  ScopeLaunch,
  ScopeLimits,
  ScopeStopOutcome,
  SeatScopes,
  SurvivorScan,
} from "#features/seats/seat-scopes.port.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import {
  isScopeOfRoot,
  parseScopeName,
  type ScopeName,
  type ScopeRoot,
  scopeNameOf,
} from "#kernel/scope-name.ts";
import type { SeatGroup } from "#kernel/seat-group.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createFrozenHold } from "./frozen-hold.ts";
import { type OwnProcesses, sparedOf } from "./own-processes.ts";
import { stopScope } from "./scope-stop.ts";

/*
 * SeatScopes for a host that keeps no grouping of a seat's processes (.dev/plans/macos-support, milestone 10): a
 * scope is a placement variable only the daemon sets, read back through ProcessFacts and ended by signals. It holds no
 * platform's code, so it runs on Linux as well as on a Mac, where the daemon composes it.
 */

/** A random suffix per spawn, as systemd's scopes have, so two spawns of one seat never share an id. */
const SCOPE_SUFFIX_BYTES = 4;
/** The stop timeout when the daemon gives none: the setting systemd's scopes run under. */
const DEFAULT_STOP_TIMEOUT_MS = 8000;
const REGEX_SPECIALS = /[.*+?^${}()|[\]\\]/gu;

/**
 * What a session holds: no cap, since the host has no grouping to hold one on, no cap for a group either, a process can
 * leave its seat, and use is added up over the processes seen.
 */
const SESSION_CAPABILITIES: ContainmentCapabilities = {
  enforcedCaps: [],
  hasGroupCaps: false,
  canLeave: true,
  usage: "summed",
};

/** What session scopes read the host through and are told by the daemon. */
interface SessionScopesDeps {
  readonly facts: ProcessFacts;
  /** Signals to a pid whose start was read just before, so a pid the host gave another process is never signalled. */
  readonly pids: Pick<PidControl, "signal">;
  readonly ids: IdSource;
  readonly logger: Logger;
  /** The root this daemon's scopes name, and the only one whose scopes it counts (docs/agent-integration.md, section 10.2). */
  readonly root: ScopeRoot;
  /** The daemon and its terminal holder, which are no seat's even where they carry a seat's scope. */
  readonly ownProcesses: OwnProcesses;
  /** How long a stop waits for the hangup before it freezes and kills what is left. */
  readonly stopTimeoutMs?: number | undefined;
}

/** One pass over the user's processes for every scope id its root started that something still carries. */
function scanSurvivors(deps: SessionScopesDeps, timeoutMs: number): SurvivorScan {
  const since = performance.now();
  const placements = userPlacements({ facts: deps.facts, spared: sparedOf(deps) });
  if (placements.kind !== "known" || performance.now() - since > timeoutMs) {
    deps.logger.error("scope scan failed; the survivors are unknown", { placements: placements.kind });
    return { kind: "unknown" };
  }
  const scopes = new Set<ScopeName>();
  for (const placement of placements.value.values()) {
    const scope = parseScopeName(placement.scope ?? "");
    if (scope.ok && isScopeOfRoot(scope.value, deps.root)) {
      scopes.add(scope.value);
    }
  }
  return { kind: "known", scopes: [...scopes].sort() };
}

/**
 * The command an operator runs to end these scopes by hand: every process of the user whose environment names one, less
 * the daemon and its terminal holder. A process whose environment the host hides is not among them, which is the
 * containment's own limit.
 */
function reclaimCommandOf(deps: SessionScopesDeps, scopes: readonly ScopeName[]): string {
  const pattern = scopes.map((scope) => scope.replace(REGEX_SPECIALS, "\\$&")).join("|");
  const others = [...sparedOf(deps)].map((pid) => `$1 != ${pid}`).join(" && ");
  return `ps eww -U "$(id -u)" -o pid=,command= | grep -E '(${SCOPE_VARIABLE}|${ISOLATED_SCOPE_VARIABLE})=(${pattern})( |$)' | awk '${others} {print $1}' | xargs kill -KILL`;
}

/** A stop of a scope in progress: the leader it was given, and its answer. */
interface Stopping {
  readonly leader: number | undefined;
  readonly done: Promise<ScopeStopOutcome>;
}

/** What one call to stop asks: its scope, the leader it names, and the stop it begins when it does not join one. */
interface StopCall {
  readonly scope: ScopeName;
  readonly leader: number | undefined;
  readonly logger: Logger;
  begin(): Promise<ScopeStopOutcome>;
}

/** `call`'s own stop, begun once the stop `running` ends, whatever that one answered. */
function afterRunning(running: Stopping, call: StopCall): Promise<ScopeStopOutcome> {
  return running.done
    .catch((error: unknown): void => {
      call.logger.warn("a stop of a scope failed before the next one began", {
        scope: call.scope,
        error: String(error),
      });
    })
    .then(() => call.begin());
}

/**
 * The stop of `call`'s scope. A call that names no leader, or the leader the stop in progress was given, joins that
 * stop, since a second stop's hangup and SIGCONT would thaw what the first had frozen before the first could kill it. A
 * call that names another leader begins its own stop once the one in progress ends, so that leader, the only way to
 * find a seat whose leader's environment the host hides, is looked for and ended in either order.
 */
function oneStopOf(stopping: Map<ScopeName, Stopping>, call: StopCall): Promise<ScopeStopOutcome> {
  const running = stopping.get(call.scope);
  if (running !== undefined && (call.leader === undefined || call.leader === running.leader)) {
    return running.done;
  }
  let begun: Promise<ScopeStopOutcome>;
  if (running === undefined) {
    begun = call.begin();
  } else {
    begun = afterRunning(running, call);
  }
  const done = begun.finally(() => {
    if (stopping.get(call.scope)?.done === done) {
      stopping.delete(call.scope);
    }
  });
  stopping.set(call.scope, { leader: call.leader, done });
  return done;
}

/** SeatScopes by placement variable, over ProcessFacts and signals alone. */
function createSessionScopes(deps: SessionScopesDeps): SeatScopes {
  const stopTimeoutMs = deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  const hold = createFrozenHold({ pids: deps.pids, logger: deps.logger });
  const stopping = new Map<ScopeName, Stopping>();
  return {
    containment: "session",
    capabilities: SESSION_CAPABILITIES,
    variables: SCOPE_VARIABLES,
    prepare: (
      seat: SeatName,
      _limits: ScopeLimits,
      placement?: { readonly group?: SeatGroup | undefined },
    ): ScopeLaunch => {
      const scope = scopeNameOf(seat, { suffix: deps.ids.token(SCOPE_SUFFIX_BYTES), rootTag: deps.root.tag });
      return {
        scope,
        argvPrefix: [],
        isolatedEnv: { [ISOLATED_SCOPE_VARIABLE]: scope },
        env: launchVariablesOf(scope, placement?.group),
      };
    },
    stop: (scope: ScopeName, leader?: number): Promise<ScopeStopOutcome> =>
      oneStopOf(stopping, {
        scope,
        leader,
        logger: deps.logger,
        begin: () => stopScope({ ...deps, stopTimeoutMs, hold }, { scope, leader }),
      }),
    reclaimCommandOf: (scopes: readonly ScopeName[]): string => reclaimCommandOf(deps, scopes),
    listSurvivors: (timeoutMs: number): Promise<SurvivorScan> =>
      Promise.resolve(scanSurvivors(deps, timeoutMs)),
  };
}

export type { SessionScopesDeps };
export { createSessionScopes, SESSION_CAPABILITIES };
