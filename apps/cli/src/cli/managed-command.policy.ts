import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import type { CommandTokens } from "./command-tokens.policy.ts";
import { buildPipeControlCommand, type PipeControlCommand } from "./pipe-control-command.policy.ts";

/**
 * `managed [--wait-ready | --wait-settled]` as parsed: what the command waits for after the daemon's first
 * answer, if anything. The request itself is on standard input, which the command reads when it runs.
 */
interface ManagedCommand {
  readonly name: "managed";
  readonly wait: "ready" | "settled" | undefined;
}

const BOTH_WAITS =
  "--wait-ready and --wait-settled cannot be combined: the first goes with a launch or an inspect request, the second with a retire";

function buildManaged(tokens: CommandTokens): Result<ManagedCommand, string> {
  const isReady = tokens.switches.has("--wait-ready");
  const isSettled = tokens.switches.has("--wait-settled");
  if (isReady && isSettled) {
    return err(BOTH_WAITS);
  }
  let wait: ManagedCommand["wait"];
  if (isReady) {
    wait = "ready";
  } else if (isSettled) {
    wait = "settled";
  }
  return ok({ name: "managed", wait });
}

/** A command to one live pipe seat, or a managed request for the daemon. */
function buildPipeOrManaged(
  name: "setModel" | "setEffort" | "answer" | "managed",
  tokens: CommandTokens,
): Result<PipeControlCommand | ManagedCommand, string> {
  if (name === "managed") {
    return buildManaged(tokens);
  }
  return buildPipeControlCommand(name, tokens);
}

export type { ManagedCommand };
export { buildPipeOrManaged };
