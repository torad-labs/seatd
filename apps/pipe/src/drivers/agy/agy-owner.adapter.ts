import type { ClaudeLaunchArgs } from "../../acp/acp.types.ts";
import type { AcpBridgeConfig } from "../../acp/acp-bridge-config.policy.ts";
import { AGY_PROFILE } from "../../adapters/agy-state/agy-paths.policy.ts";
import {
  type DesktopOwner,
  resolveDesktopOwner,
} from "../../adapters/host-files/agy-desktop-owner.adapter.ts";

function desktopOwner(bridge: AcpBridgeConfig, launch: ClaudeLaunchArgs): DesktopOwner | undefined {
  const owner = resolveDesktopOwner(bridge, launch, AGY_PROFILE);
  if (!owner && bridge.isInteractive === true) {
    // The terminal was asked for by name, and there is nothing to run AGY on. No other way is tried in its place.
    throw new Error(
      "--agy-wire=interactive found nothing to run AGY on: it needs AGY's own profile under HOME with its settings.json, seatd's screen library beside seatd-pipe or in ~/.local/lib/seatd, a permission mode AGY has, and for a resume that conversation's transcript",
    );
  }
  return owner;
}

export { desktopOwner };
