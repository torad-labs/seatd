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

export { desktopOwner, mountSdkBundle };
