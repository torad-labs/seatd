import type { ClaudeLaunchArgs } from "../../acp/acp.types.ts";
import type { AcpBridgeConfig } from "../../acp/acp-bridge-config.policy.ts";
import { AGY_PROFILE } from "../../adapters/agy-state/agy-paths.policy.ts";
import {
  type DesktopOwner,
  resolveDesktopOwner,
} from "../../adapters/host-files/agy-desktop-owner.adapter.ts";

function desktopOwner(bridge: AcpBridgeConfig, launch: ClaudeLaunchArgs): DesktopOwner | undefined {
  const owner = resolveDesktopOwner(bridge, launch, AGY_PROFILE);
  const isOnTerminal =
    bridge.isInteractive === true ||
    (bridge.isLaunched && bridge.isRecorded !== true && bridge.hasExplicitWire !== true);
  if (!owner && isOnTerminal) {
    // There is nothing to run AGY on. No other way is tried in its place.
    throw new Error(
      "found nothing to run AGY on: it needs AGY's own profile under HOME, and seatd's screen library beside seatd-pipe or in ~/.local/lib/seatd",
    );
  }
  return owner;
}

export { desktopOwner };
