import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { type CommandTokens, operandAt } from "./command-tokens.policy.ts";
import { parseDurationMs } from "./duration.policy.ts";

/*
 * `seatd wait <seat> [--until <states>] [--timeout <duration>]`: blocks on seat events until the seat reaches
 * one of the requested semantic activity/lifecycle states (`idle`, `waiting`, `working`, `dead`/`exited`).
 */

type WaitTargetState = "idle" | "waiting" | "working" | "dead";

interface WaitCommand {
  readonly name: "wait";
  readonly seat: string;
  readonly until: readonly WaitTargetState[];
  readonly timeoutMs: number | undefined;
}

const DEFAULT_UNTIL: readonly WaitTargetState[] = ["idle", "waiting", "dead"];

function normalizeTargetState(word: string): WaitTargetState | undefined {
  const trimmed = word.trim();
  if (trimmed === "exited" || trimmed === "dead") {
    return "dead";
  }
  if (trimmed === "idle" || trimmed === "waiting" || trimmed === "working") {
    return trimmed;
  }
  return undefined;
}

function parseUntilStates(raw: string | undefined): Result<readonly WaitTargetState[], string> {
  if (raw === undefined) {
    return ok(DEFAULT_UNTIL);
  }
  const chosen: WaitTargetState[] = [];
  for (const part of raw.split(",")) {
    const normalized = normalizeTargetState(part);
    if (normalized === undefined) {
      return err("--until states must be drawn from idle, waiting, working, dead (or exited)");
    }
    if (!chosen.includes(normalized)) {
      chosen.push(normalized);
    }
  }
  if (chosen.length === 0) {
    return err("--until must name at least one state");
  }
  return ok(chosen);
}

function buildWaitCommand(tokens: CommandTokens): Result<WaitCommand, string> {
  const until = parseUntilStates(tokens.values.get("--until"));
  if (!until.ok) {
    return until;
  }
  const rawTimeout = tokens.values.get("--timeout");
  let timeoutMs: number | undefined;
  if (rawTimeout !== undefined) {
    const parsedTimeout = parseDurationMs(rawTimeout, "--timeout");
    if (!parsedTimeout.ok) {
      return parsedTimeout;
    }
    timeoutMs = parsedTimeout.value;
  }
  return ok({
    name: "wait",
    seat: operandAt(tokens, 0),
    until: until.value,
    timeoutMs,
  });
}

export type { WaitCommand, WaitTargetState };
export { buildWaitCommand };
