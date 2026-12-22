import { CLI_VERSION } from "../cli/cli-version.ts";
import type { UpgradeMode } from "../cli/upgrade-command.policy.ts";
import type { PlatformMove } from "../views/upgrade-view.policy.ts";
import { compareReleaseVersions, parseReleaseVersion } from "./release-version.policy.ts";

/*
 * Whether `seatd upgrade` has anything to do: another version to move to, or the machine's own build of this one, as an
 * Intel build on Apple silicon would otherwise stay for good.
 */

/** The platforms a release installed here moves between, when this build is not of the machine's own. */
function moveOf(installed: {
  readonly builtPlatform: string;
  readonly platform: string;
}): PlatformMove | undefined {
  const { builtPlatform: from, platform: to } = installed;
  if (from === to) {
    return undefined;
  }
  return { from, to };
}

/**
 * Why nothing needs doing to move to `target`, or undefined when it is a change; a rollback names none and always is.
 * The version installed is a change when the release has it for the machine's own platform and this build is of another.
 */
function reasonToStay(
  mode: UpgradeMode,
  input: { readonly target: string | undefined; readonly move: PlatformMove | undefined },
): string | undefined {
  const { target } = input;
  const current = parseReleaseVersion(CLI_VERSION);
  const wanted = parseReleaseVersion(target ?? "");
  if (current === undefined || wanted === undefined) {
    return undefined;
  }
  const order = compareReleaseVersions(wanted, current);
  if (order === 0 && input.move !== undefined) {
    return undefined;
  }
  if (order === 0) {
    return `seatd ${CLI_VERSION} is installed already`;
  }
  if (order < 0 && mode.kind === "latest") {
    return `seatd ${CLI_VERSION} is newer than the latest release, ${target}; --to ${target} moves to it`;
  }
  return undefined;
}

export { moveOf, reasonToStay };
