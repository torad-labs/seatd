import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { readVariable, type VariableNames } from "@seatd/protocol/variable-names";
import type { CliEnvironment } from "./cli-environment.types.ts";
import type { ParsedCommand } from "./command-line.policy.ts";

// A blank seat token normally counts as unset. Fleet must not turn it into a host assignment.
function hasBlankSeatToken(env: CliEnvironment["env"]): boolean {
  const { current, former } = SEATD_VARIABLE.seatToken;
  return [current, ...former].some((name) => env[name]?.trim() === "");
}

function isAnyNamed(env: CliEnvironment["env"], variables: readonly VariableNames[]): boolean {
  return variables.some(({ current, former }) =>
    [current, ...former].some((name) => env[name] !== undefined),
  );
}

// Even an empty or conflicting credential alias must prevent fallback to the host token.
function hasNonHostCredential(env: CliEnvironment["env"]): boolean {
  return isAnyNamed(env, [SEATD_VARIABLE.attachToken, SEATD_VARIABLE.seatToken]);
}

/** Whether any of the token's names holds one, two that conflict included. */
function holdsToken(env: CliEnvironment["env"], token: VariableNames): boolean {
  const held = readVariable(env, token);
  return !held.ok || held.value !== undefined;
}

const REFUSAL = {
  done: `done runs inside a seat: this environment has no seat identity (${SEATD_VARIABLE.seatToken.current} is not set)`,
  isolate: "isolate requires the local host",
  attemptLeases: "attempt leases require the local host",
  taskSignals: "task signals require the local host",
  fleet: "fleet requires local host or seat credentials",
  current: "fleet current reads this seat's own assignment and needs the seat's own credentials",
} as const;
type CredentialRefusal = (typeof REFUSAL)[keyof typeof REFUSAL];

// Neither spend a one-shot attach token nor mistake its holder for the owner.
function hasAttachToken(env: CliEnvironment["env"]): boolean {
  return holdsToken(env, SEATD_VARIABLE.attachToken);
}

function fleetRefusal(isCurrent: boolean, env: CliEnvironment["env"]): CredentialRefusal | undefined {
  const seat = readVariable(env, SEATD_VARIABLE.seatToken);
  if (isCurrent && seat.ok && seat.value === undefined) {
    return REFUSAL.current;
  }
  if (hasAttachToken(env) || hasBlankSeatToken(env)) {
    return REFUSAL.fleet;
  }
  return undefined;
}

export function credentialRefusal(
  command: ParsedCommand,
  env: CliEnvironment["env"],
): CredentialRefusal | undefined {
  if (
    command.name === "isolate" &&
    (hasNonHostCredential(env) || isAnyNamed(env, [SEATD_VARIABLE.roleToken, SEATD_VARIABLE.daemonToken]))
  ) {
    return REFUSAL.isolate;
  }
  // A Done names no seat: the seat token names it, so a caller without one has no run to end.
  if (command.name === "done" && !holdsToken(env, SEATD_VARIABLE.seatToken)) {
    return REFUSAL.done;
  }
  if (command.name === "attemptLeases" && hasNonHostCredential(env)) {
    return REFUSAL.attemptLeases;
  }
  if (command.name === "taskSignals" && hasAttachToken(env)) {
    return REFUSAL.taskSignals;
  }
  if (command.name === "fleet") {
    return fleetRefusal(command.isCurrent === true, env);
  }
  return undefined;
}
