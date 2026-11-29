import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { type CommandTokens, operandAt } from "./command-tokens.policy.ts";

/** Whole numbers from 1, at most six digits, joined by `x`; the daemon judges what the daemon's limits allow. */
const SIZE = /^(?<cols>[1-9]\d{0,5})x(?<rows>[1-9]\d{0,5})$/u;

const SIZE_HINT = "the size is <cols>x<rows> in whole numbers, such as 200x60";

/** `resize <seat> <cols>x<rows>`: the seat's terminal, which every viewer sees. */
export interface ResizeCommand {
  readonly name: "resize";
  readonly seat: string;
  readonly cols: number;
  readonly rows: number;
}

export function buildResize(tokens: CommandTokens): Result<ResizeCommand, string> {
  const size = operandAt(tokens, 1);
  const parts = SIZE.exec(size)?.groups;
  if (parts === undefined) {
    return err(`bad size ${size}; ${SIZE_HINT}`);
  }
  return ok({
    name: "resize",
    seat: operandAt(tokens, 0),
    cols: Number(parts.cols),
    rows: Number(parts.rows),
  });
}
