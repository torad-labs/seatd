import { isHostSession } from "@seatd/protocol/host-session";
import type { ClaudeLaunchArgs } from "../../acp/acp.types.ts";
import type { AcpBridgeConfig } from "../../acp/acp-bridge-config.policy.ts";
import { AGY_PLUGINS, AGY_PROFILE } from "../../adapters/agy-state/agy-paths.policy.ts";
import {
  type DesktopOwner,
  resolveDesktopOwner,
} from "../../adapters/host-files/agy-desktop-owner.adapter.ts";
import { join } from "../../adapters/host-files/agy-folder.policy.ts";
import { registerBundle } from "../../adapters/host-files/agy-terminal-registration.adapter.ts";
import { hasLinuxTerminal } from "../../composition/platform.ts";

function desktopOwner(bridge: AcpBridgeConfig, launch: ClaudeLaunchArgs): DesktopOwner | undefined {
  if (!hasLinuxTerminal()) {
    return;
  }
  return resolveDesktopOwner(bridge, launch, AGY_PROFILE);
}
/** A Desktop wire or standalone Desktop UUID names the same print endpoint.
 * Keep the record protocol, launcher handover and configured ACP services on
 * their own entry paths. Select once, before starting either process. */
function desktopPrint(bridge: AcpBridgeConfig, launch: ClaudeLaunchArgs): boolean {
  if (
    bridge.isRecorded === true ||
    launch.fork !== undefined ||
    launch.permissionMode !== "default" ||
    bridge.extraSettingsPaths.length > 0 ||
    bridge.mcpSharePath !== undefined ||
    bridge.ownMcpConfigPath !== undefined ||
    bridge.peerSocket !== undefined
  ) {
    return false;
  }
  if (bridge.hasExplicitWire === true) {
    return true;
  }
  if (bridge.isLaunched || launch.resume !== undefined) {
    return false;
  }
  return (
    isHostSession(Bun.env.CLAUDE_CODE_HOST_SESSION_ID ?? "") ||
    (launch.sessionId !== undefined && isHostSession(`local_${launch.sessionId}`))
  );
}
function mountSdkBundle(
  source: string,
  home: string,
  namespace: string[],
  name: "ccd" | "seatd-desktop" = "seatd-desktop",
): (() => void) | undefined {
  return registerBundle(
    source,
    { plugins: join(home, AGY_PLUGINS), profile: join(home, AGY_PROFILE) },
    namespace,
    name,
  );
}

export { desktopOwner, desktopPrint, mountSdkBundle };
