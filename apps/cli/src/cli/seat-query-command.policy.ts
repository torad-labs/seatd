import type { Result } from "@seatd/protocol/protocol-result";
import type { CommandTokens } from "./command-tokens.policy.ts";
import { buildScreenState, type ScreenStateCommand } from "./screen-state-command.policy.ts";
import { buildSeatProcessCheck, type SeatProcessCheckCommand } from "./seat-process-check-command.policy.ts";
import { buildSignal, type SignalCommand } from "./signal-command.policy.ts";

/** The commands that name one seat and ask about or act on its process, each with operands of its own. */
export function buildSeatQuery(
  name: "signal" | "screenState" | "seatProcessCheck",
  tokens: CommandTokens,
): Result<SignalCommand | ScreenStateCommand | SeatProcessCheckCommand, string> {
  switch (name) {
    case "signal":
      return buildSignal(tokens);
    case "screenState":
      return buildScreenState(tokens);
    default:
      return buildSeatProcessCheck(tokens);
  }
}
