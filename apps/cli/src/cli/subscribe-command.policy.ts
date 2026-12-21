import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import type { CommandTokens } from "./command-tokens.policy.ts";
import { parseSilentFor } from "./silent-for.policy.ts";

export type SubscribeTarget =
  | { readonly kind: "seat"; readonly seat: string }
  | { readonly kind: "group"; readonly group: string }
  | { readonly kind: "all" };

export interface SubscribeCommand {
  readonly name: "subscribe";
  readonly target: SubscribeTarget;
  readonly isUntilStdinCloses: boolean;
  /** `--silent-for`: the stream also says when the seat goes silent this long, and when it resumes. One seat only. */
  readonly silentForMs?: number | undefined;
}

export function buildSubscribe(tokens: CommandTokens): Result<SubscribeCommand, string> {
  if (tokens.operands.length > 1) {
    return err("subscribe takes at most one seat");
  }
  const [seat] = tokens.operands;
  const group = tokens.values.get("--group");
  const isAll = tokens.switches.has("--all");
  const isUntilStdinCloses = tokens.switches.has("--until-stdin-closes");

  const selected = Number(seat !== undefined) + Number(group !== undefined) + Number(isAll);
  if (selected === 0) {
    return err("subscribe requires <seat>, --group <group>, or --all");
  }
  if (selected > 1) {
    return err("subscribe takes only one of <seat>, --group, or --all");
  }
  const silentForMs = parseSilentFor(tokens);
  if (!silentForMs.ok) {
    return silentForMs;
  }
  if (silentForMs.value !== undefined && seat === undefined) {
    return err("subscribe --silent-for watches one seat; name it instead of --group or --all");
  }
  if (isAll) {
    return ok({ name: "subscribe", target: { kind: "all" }, isUntilStdinCloses });
  }
  if (group !== undefined) {
    if (group.length === 0) {
      return err("subscribe --group requires a non-empty group");
    }
    return ok({ name: "subscribe", target: { kind: "group", group }, isUntilStdinCloses });
  }
  return ok({
    name: "subscribe",
    target: { kind: "seat", seat: seat ?? "" },
    isUntilStdinCloses,
    ...(silentForMs.value !== undefined && { silentForMs: silentForMs.value }),
  });
}
