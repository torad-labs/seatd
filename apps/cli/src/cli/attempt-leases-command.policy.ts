import { REPLY_TIMEOUT_MS, WAIT_REPLY_SLACK_MS } from "@seatd/client/seatd-client";
import { type AttemptLeaseRequest, parseAttemptLease } from "@seatd/protocol/attempt-leases";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { WAIT_ANSWER_GRACE_MS } from "@seatd/protocol/waits";
import type { CommandTokens } from "./command-tokens.policy.ts";

interface AttemptLeasesCommand {
  readonly name: "attemptLeases";
  readonly request: AttemptLeaseRequest;
  readonly isJsonl: boolean;
}

const NUMBERS = new Set(["fence", "ttlMs", "afterSeq", "cursor", "limit", "timeoutMs"]);
const NUMBER = /^(?:0|[1-9]\d*)$/u;
const DASH = /-(?<letter>[a-z])/gu;
const LONGEST_WAIT: number = REPLY_TIMEOUT_MS - WAIT_ANSWER_GRACE_MS - WAIT_REPLY_SLACK_MS;

export type { AttemptLeasesCommand };
export function buildAttemptLeases(tokens: CommandTokens): Result<AttemptLeasesCommand, string> {
  const action = tokens.operands[0] ?? "";
  const isJsonl = tokens.switches.has("--jsonl");
  if (isJsonl && action !== "events") {
    return err("--jsonl applies only to events");
  }
  const args: Record<string, JsonValue> = { action };
  for (const [flag, raw] of tokens.values) {
    const key = flag.slice(2).replace(DASH, (_match, letter: string) => letter.toUpperCase());
    if (NUMBERS.has(key) && !NUMBER.test(raw)) {
      return err("expected a decimal integer");
    }
    if (NUMBERS.has(key)) {
      args[key] = Number(raw);
    } else {
      args[key] = raw;
    }
  }
  const parsed = parseAttemptLease(args);
  if (!parsed.ok) {
    return err(parsed.error.reason);
  }
  if (parsed.value.action === "events" && (parsed.value.timeoutMs ?? 0) > LONGEST_WAIT) {
    return err(`--timeout-ms must be at most ${LONGEST_WAIT}`);
  }
  return ok({ name: "attemptLeases", request: parsed.value, isJsonl });
}
