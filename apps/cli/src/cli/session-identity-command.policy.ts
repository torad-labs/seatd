import { type CommandTokens, operandAt } from "./command-tokens.policy.ts";

export type SessionIdentityCommand =
  | { readonly name: "sessionInspect"; readonly seat: string }
  | {
      readonly name: "sessionBind";
      readonly seat: string;
      readonly sessionId: string;
      readonly selection: string;
    }
  | { readonly name: "sessionClear"; readonly seat: string; readonly selection: string };

export function buildSessionIdentityCommand(
  name: SessionIdentityCommand["name"],
  tokens: CommandTokens,
): SessionIdentityCommand {
  const seat = operandAt(tokens, 0);
  if (name === "sessionInspect") {
    return { name, seat };
  }
  if (name === "sessionBind") {
    return { name, seat, sessionId: operandAt(tokens, 1), selection: operandAt(tokens, 2) };
  }
  return { name, seat, selection: operandAt(tokens, 1) };
}
