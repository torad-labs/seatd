import { CLI_VARIABLE } from "@seatd/client/fleet-root";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { readVariable } from "@seatd/protocol/variable-names";
import type { CliEnvironment } from "./cli-environment.types.ts";
import type { ParsedCommand } from "./command-line.policy.ts";

// A blank seat token normally counts as unset. Fleet must not turn it into a host assignment.
function hasBlankSeatToken(env: CliEnvironment["env"]): boolean {
  const { current, former } = CLI_VARIABLE.seatToken;
  return [current, ...former].some((name) => env[name]?.trim() === "");
}

// Even an empty or conflicting credential alias must prevent fallback to the host token.
function hasNonHostCredential(env: CliEnvironment["env"]): boolean {
  return [CLI_VARIABLE.attachToken, CLI_VARIABLE.seatToken].some(({ current, former }) =>
    [current, ...former].some((key) => env[key] !== undefined),
  );
}

// A Done names no seat: the seat token names it, so a caller without one has no run to end.
function hasSeatToken(env: CliEnvironment["env"]): boolean {
  const { current, former } = CLI_VARIABLE.seatToken;
  return [current, ...former].some((name) => (env[name]?.trim() ?? "") !== "");
}

const REFUSAL = {
  done: `done runs inside a seat: this environment has no seat identity (${SEATD_VARIABLE.seatToken.current} is not set)`,
  isolate: "isolate requires the local host",
  attemptLeases: "attempt leases require the local host",
  taskSignals: "task signals require the local host",
  fleet: "fleet requires local host or seat credentials",
} as const;
type CredentialRefusal = (typeof REFUSAL)[keyof typeof REFUSAL];

export function credentialRefusal(
  command: ParsedCommand,
  env: CliEnvironment["env"],
): CredentialRefusal | undefined {
  if (
    command.name === "isolate" &&
    (hasNonHostCredential(env) ||
      [SEATD_VARIABLE.roleToken, SEATD_VARIABLE.daemonToken].some(({ current, former }) =>
        [current, ...former].some((key) => env[key] !== undefined),
      ))
  ) {
    return REFUSAL.isolate;
  }
  if (command.name === "done" && !hasSeatToken(env)) {
    return REFUSAL.done;
  }
  if (command.name === "attemptLeases" && hasNonHostCredential(env)) {
    return REFUSAL.attemptLeases;
  }
  if (command.name === "taskSignals" || command.name === "fleet") {
    // Neither spend a one-shot attach token nor mistake its holder for the owner.
    const attach = readVariable(env, CLI_VARIABLE.attachToken);
    const isFleet = command.name === "fleet";
    if (!attach.ok || attach.value !== undefined || (isFleet && hasBlankSeatToken(env))) {
      return REFUSAL[command.name];
    }
  }
  return undefined;
}
