import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { isPositiveSafePid, isProcStart } from "@seatd/protocol/verb-seat-process-check";
import { type CommandTokens, operandAt } from "./command-tokens.policy.ts";

const POSITIVE_PID = /^[1-9]\d*$/u;

export interface SeatProcessCheckCommand {
  readonly name: "seatProcessCheck";
  readonly seat: string;
  readonly pid: number;
  readonly procStart: string;
}

export function buildSeatProcessCheck(tokens: CommandTokens): Result<SeatProcessCheckCommand, string> {
  const pidText = operandAt(tokens, 1);
  const pid = Number(pidText);
  if (!(POSITIVE_PID.test(pidText) && isPositiveSafePid(pid))) {
    return err("pid must be a positive safe integer");
  }
  const procStart = operandAt(tokens, 2);
  if (!isProcStart(procStart)) {
    return err("procStart must be a bounded positive decimal string");
  }
  return ok({ name: "seatProcessCheck", seat: operandAt(tokens, 0), pid, procStart });
}
