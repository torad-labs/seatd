import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import type { ResolveSessionArguments } from "@seatd/protocol/verb-resolve-session";
import type { CommandTokens } from "./command-tokens.policy.ts";

/** `seatd resolve`: a session reference, each field from its flag (35-durable-turn-inbox.md section 8). */
export interface ResolveCommand {
  readonly name: "resolve";
  readonly ref: ResolveSessionArguments;
}

/** The reference the flags give. At least one; the daemon judges each one's shape. */
export function buildResolve(tokens: CommandTokens): Result<ResolveCommand, string> {
  const seat = tokens.values.get("--seat");
  const desktopId = tokens.values.get("--desktop");
  const sessionId = tokens.values.get("--session");
  if (seat === undefined && desktopId === undefined && sessionId === undefined) {
    return err("resolve needs at least one of --seat NAME, --desktop LOCAL_ID or --session ID");
  }
  const ref: { seat?: string; desktopId?: string; sessionId?: string } = {};
  if (seat !== undefined) {
    ref.seat = seat;
  }
  if (desktopId !== undefined) {
    ref.desktopId = desktopId;
  }
  if (sessionId !== undefined) {
    ref.sessionId = sessionId;
  }
  return ok({ name: "resolve", ref });
}
