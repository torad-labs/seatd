import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { MAX_CAPTURE_LINES } from "@seatd/protocol/verb-capture";
import { type CommandTokens, operandAt } from "./command-tokens.policy.ts";

const WHOLE_NUMBER = /^\d+$/u;

export interface CaptureCommand {
  readonly name: "capture";
  readonly seat: string;
  readonly lines: number | undefined;
}

export function buildCapture(tokens: CommandTokens): Result<CaptureCommand, string> {
  const raw = tokens.values.get("--lines");
  if (raw === undefined) {
    return ok({ name: "capture", seat: operandAt(tokens, 0), lines: undefined });
  }
  const lines = Number(raw);
  if (!(WHOLE_NUMBER.test(raw) && Number.isInteger(lines)) || lines < 1 || lines > MAX_CAPTURE_LINES) {
    return err(`capture --lines must be an integer from 1 to ${MAX_CAPTURE_LINES}`);
  }
  return ok({ name: "capture", seat: operandAt(tokens, 0), lines });
}
