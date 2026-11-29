import { err, ok, type Result } from "@seatd/protocol/protocol-result";

/*
 * Human-friendly duration parser for CLI timeouts (`500`, `500ms`, `30s`, `5m`, `1h`).
 */

const DURATION_PATTERN = /^(?<amount>\d+)(?<unit>ms|s|m|h)?$/u;
const UNIT_MULTIPLIERS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
};
const MAX_DURATION_MS = 86_400_000;

function parseDurationMs(raw: string, flagName: string): Result<number, string> {
  const match = DURATION_PATTERN.exec(raw.trim());
  if (match === null) {
    return err(`${flagName} must be a positive duration such as 500ms, 30s, 5m or 5000`);
  }
  const amount = Number(match.groups?.amount ?? "0");
  const unit = match.groups?.unit ?? "ms";
  const multiplier = UNIT_MULTIPLIERS[unit] ?? 1;
  const totalMs = amount * multiplier;
  if (!Number.isSafeInteger(totalMs) || totalMs <= 0 || totalMs > MAX_DURATION_MS) {
    return err(`${flagName} must be between 1ms and 24h`);
  }
  return ok(totalMs);
}

export { parseDurationMs };
