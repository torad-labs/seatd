import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import type { CommandTokens } from "./command-tokens.policy.ts";
import { parseDurationMs } from "./duration.policy.ts";
import { parseSilentFor } from "./silent-for.policy.ts";

/*
 * `seatd wait <seat> [--until <states>] [--timeout <duration>]`: blocks on seat events until the seat reaches
 * one of the requested semantic activity/lifecycle states (`idle`, `waiting`, `working`, `dead`/`exited`).
 * `seatd wait --capacity [--timeout <duration>]`: blocks until a spawn would be admitted, naming no seat.
 */

/** `silent` is no activity state: the seat printed nothing for `--silent-for`, whatever its processes do. */
type WaitTargetState = "idle" | "waiting" | "working" | "dead" | "silent";

interface SeatWaitCommand {
  readonly name: "wait";
  readonly seat: string;
  readonly until: readonly WaitTargetState[];
  readonly timeoutMs: number | undefined;
  /** `--silent-for`, which `--until ...,silent` needs and nothing else takes. */
  readonly silentForMs?: number | undefined;
}

/** `wait --capacity`: no seat, only how long to wait at most. */
interface CapacityWaitCommand {
  readonly name: "wait";
  readonly isCapacity: true;
  readonly timeoutMs: number | undefined;
}

type WaitCommand = SeatWaitCommand | CapacityWaitCommand;

const DEFAULT_UNTIL: readonly WaitTargetState[] = ["idle", "waiting", "dead"];

function normalizeTargetState(word: string): WaitTargetState | undefined {
  const trimmed = word.trim();
  if (trimmed === "exited" || trimmed === "dead") {
    return "dead";
  }
  if (trimmed === "idle" || trimmed === "waiting" || trimmed === "working" || trimmed === "silent") {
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
      return err("--until states must be drawn from idle, waiting, working, dead (or exited), silent");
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

function parseTimeout(tokens: CommandTokens): Result<number | undefined, string> {
  const rawTimeout = tokens.values.get("--timeout");
  if (rawTimeout === undefined) {
    return ok(undefined);
  }
  return parseDurationMs(rawTimeout, "--timeout");
}

/** `wait --capacity` names no seat and no states: a slot is what it waits for. */
function buildCapacityWait(tokens: CommandTokens): Result<CapacityWaitCommand, string> {
  const [extra] = tokens.operands;
  if (extra !== undefined) {
    return err(`unexpected argument ${extra}; wait --capacity names no seat`);
  }
  if (tokens.values.has("--until") || tokens.values.has("--silent-for")) {
    return err("--until and --silent-for wait on a seat; wait --capacity waits for a slot");
  }
  const timeoutMs = parseTimeout(tokens);
  if (!timeoutMs.ok) {
    return timeoutMs;
  }
  return ok({ name: "wait", isCapacity: true, timeoutMs: timeoutMs.value });
}

function buildSeatWait(tokens: CommandTokens): Result<SeatWaitCommand, string> {
  const [seat, extra] = tokens.operands;
  if (seat === undefined) {
    return err("missing <seat>");
  }
  if (extra !== undefined) {
    return err(`unexpected argument ${extra}`);
  }
  const until = parseUntilStates(tokens.values.get("--until"));
  if (!until.ok) {
    return until;
  }
  const timeoutMs = parseTimeout(tokens);
  if (!timeoutMs.ok) {
    return timeoutMs;
  }
  const silentForMs = parseSilentFor(tokens);
  if (!silentForMs.ok) {
    return silentForMs;
  }
  const isWaitingOnSilence = until.value.includes("silent");
  if (isWaitingOnSilence && silentForMs.value === undefined) {
    return err("--until silent needs --silent-for <duration>");
  }
  if (!isWaitingOnSilence && silentForMs.value !== undefined) {
    return err("--silent-for needs silent among the --until states");
  }
  return ok({
    name: "wait",
    seat,
    until: until.value,
    timeoutMs: timeoutMs.value,
    ...(silentForMs.value !== undefined && { silentForMs: silentForMs.value }),
  });
}

function buildWaitCommand(tokens: CommandTokens): Result<WaitCommand, string> {
  if (tokens.switches.has("--capacity")) {
    return buildCapacityWait(tokens);
  }
  return buildSeatWait(tokens);
}

export type { CapacityWaitCommand, SeatWaitCommand, WaitCommand, WaitTargetState };
export { buildWaitCommand };
