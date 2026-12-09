import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { parseReleaseVersion } from "../upgrade/release-version.policy.ts";
import type { CommandTokens } from "./command-tokens.policy.ts";

/** What `seatd upgrade` is asked to do: move to the latest release, only say whether one is newer, move to one version, or put back the build the last change replaced. */
export type UpgradeMode =
  | { readonly kind: "latest" }
  | { readonly kind: "check" }
  | { readonly kind: "to"; readonly version: string }
  | { readonly kind: "rollback" };

/** `upgrade [--check | --to <version> | --rollback]` as parsed. */
export interface UpgradeCommand {
  readonly name: "upgrade";
  readonly mode: UpgradeMode;
}

/** The mode the flags name. Each flag is a mode of its own, so two together are refused rather than one dropped. */
export function buildUpgrade(tokens: CommandTokens): Result<UpgradeCommand, string> {
  const to = tokens.values.get("--to");
  const isCheck = tokens.switches.has("--check");
  const isRollback = tokens.switches.has("--rollback");
  if ([to !== undefined, isCheck, isRollback].filter(Boolean).length > 1) {
    return err("--check, --to and --rollback are each used alone");
  }
  if (isCheck) {
    return ok({ name: "upgrade", mode: { kind: "check" } });
  }
  if (isRollback) {
    return ok({ name: "upgrade", mode: { kind: "rollback" } });
  }
  if (to === undefined) {
    return ok({ name: "upgrade", mode: { kind: "latest" } });
  }
  const version = parseReleaseVersion(to);
  if (version === undefined) {
    return err(`--to takes a release's version, such as v0.2.0, not ${to}`);
  }
  return ok({ name: "upgrade", mode: { kind: "to", version: version.text } });
}
