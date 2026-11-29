import { type CommandTokens, operandAt } from "./command-tokens.policy.ts";

/** `stop <seat> [--episode-label <label>]` as parsed. A label the caller did not give is left out. */
export interface StopCommand {
  readonly name: "stop";
  readonly seat: string;
  readonly episodeLabel?: string;
}

export function buildStop(tokens: CommandTokens): StopCommand {
  const seat = operandAt(tokens, 0);
  const episodeLabel = tokens.values.get("--episode-label");
  if (episodeLabel === undefined) {
    return { name: "stop", seat };
  }
  return { name: "stop", seat, episodeLabel };
}
