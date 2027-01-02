import type { ProcessFacts, Read } from "./process-facts.port.ts";

/*
 * The placement a session containment gives a seat's processes: two variables only the daemon sets, which every
 * descendant inherits on any terminal, in any session, whoever its parent now is. A caller's `SEATD_` variables
 * never reach a seat's launch (spawn-env.policy.ts). Nothing here holds a platform.
 */

/** The id of the seat scope a process was placed in. */
const SCOPE_VARIABLE = "SEATD_SCOPE";
/** The group that scope runs in, for a seat in a group. */
const SCOPE_GROUP_VARIABLE = "SEATD_SCOPE_GROUP";
/** The inherited socketpair descriptor number carrying the K3 capability broker channel. */
const BROKER_FD_VARIABLE = "SEATD_BROKER_FD";
/** The whole environment of a program its launcher starts for it, as JSON: read by the launcher and never passed on. */
const PROGRAM_ENV_VARIABLE = "SEATD_PIPE_PROGRAM_ENV";
const ISOLATED_SCOPE_VARIABLE = "PTY_SCOPE_ID";
const SCOPE_VARIABLES: readonly string[] = [SCOPE_VARIABLE, SCOPE_GROUP_VARIABLE];
/** Every variable that places a process in a scope. */
const PLACEMENT_VARIABLES: readonly string[] = [...SCOPE_VARIABLES, ISOLATED_SCOPE_VARIABLE];

/** Where one process says it was placed: each undefined where its environment does not carry it. */
interface Placement {
  readonly scope: string | undefined;
  readonly group: string | undefined;
}

/** The scope an environment names, by the variable the daemon sets or, inside an isolated seat, by that seat's own. */
function placedScopeOf(environment: ReadonlyMap<string, string | undefined>): string | undefined {
  return environment.get(SCOPE_VARIABLE) ?? environment.get(ISOLATED_SCOPE_VARIABLE);
}

/**
 * Where `pid` was placed, as its environment says. An environment the host will not show (macOS hides a restricted
 * binary's) is unreadable, never a process placed nowhere.
 */
function placementOf(facts: ProcessFacts, pid: number): Read<Placement> {
  const read = facts.environment(pid, PLACEMENT_VARIABLES);
  if (read.kind !== "known") {
    return read;
  }
  return {
    kind: "known",
    value: {
      scope: placedScopeOf(read.value),
      group: read.value.get(SCOPE_GROUP_VARIABLE),
    },
  };
}

/** The variables a launch into scope `scope` sets, and the group's for a seat in a group. */
function launchVariablesOf(scope: string, group?: string): Readonly<Record<string, string>> {
  // Pairs, since the keys are variable names the naming rule would read as property names.
  const pairs: [string, string][] = [[SCOPE_VARIABLE, scope]];
  if (group !== undefined) {
    pairs.push([SCOPE_GROUP_VARIABLE, group]);
  }
  return Object.fromEntries(pairs);
}

export type { Placement };
export {
  BROKER_FD_VARIABLE,
  ISOLATED_SCOPE_VARIABLE,
  launchVariablesOf,
  PLACEMENT_VARIABLES,
  PROGRAM_ENV_VARIABLE,
  placedScopeOf,
  placementOf,
  SCOPE_GROUP_VARIABLE,
  SCOPE_VARIABLE,
  SCOPE_VARIABLES,
};
