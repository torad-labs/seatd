import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { MIN_SILENT_FOR_MS } from "@seatd/protocol/seat-silence";
import type { CommandTokens } from "./command-tokens.policy.ts";
import { parseDurationMs } from "./duration.policy.ts";

/** `--silent-for <duration>`: how long a seat prints nothing before `subscribe` and `wait` call it silent. */
export function parseSilentFor(tokens: CommandTokens): Result<number | undefined, string> {
  const raw = tokens.values.get("--silent-for");
  if (raw === undefined) {
    return ok(undefined);
  }
  const silentForMs = parseDurationMs(raw, "--silent-for");
  if (!silentForMs.ok) {
    return silentForMs;
  }
  if (silentForMs.value < MIN_SILENT_FOR_MS) {
    return err("--silent-for must be at least 1s");
  }
  return silentForMs;
}
