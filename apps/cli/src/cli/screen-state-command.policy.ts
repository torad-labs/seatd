import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import type { CommandTokens } from "./command-tokens.policy.ts";

export type ScreenStateCommand = { readonly name: "screenState" } & (
  | { readonly seat: string }
  | { readonly provider: string }
);

export function buildScreenState(tokens: CommandTokens): Result<ScreenStateCommand, string> {
  const seat = tokens.values.get("--seat");
  const provider = tokens.values.get("--provider");
  if ((seat === undefined) === (provider === undefined) || seat === "" || provider === "") {
    return err("screenState needs exactly one of --seat NAME or --provider PROVIDER");
  }
  if (seat !== undefined) {
    return ok({ name: "screenState", seat });
  }
  if (provider !== undefined) {
    return ok({ name: "screenState", provider });
  }
  return err("screenState needs a source");
}
