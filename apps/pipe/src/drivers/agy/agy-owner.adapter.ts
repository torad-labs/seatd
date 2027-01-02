import type { ClaudeLaunchArgs } from "../../acp/acp.types.ts";
import { AGY_PROFILE } from "../../adapters/agy-state/agy-paths.policy.ts";
import {
  type DesktopOwner,
  resolveDesktopOwner,
} from "../../adapters/host-files/agy-desktop-owner.adapter.ts";

/** What AGY runs on. There is one way to run it, and no other is tried in its place. */
function desktopOwner(launch: ClaudeLaunchArgs, home: string | undefined): DesktopOwner {
  const owner = resolveDesktopOwner(launch, AGY_PROFILE, home);
  if (!owner) {
    throw new Error(
      "found nothing to run AGY on: it needs AGY's own profile under HOME, and seatd's screen library beside seatd-pipe or in ~/.local/lib/seatd",
    );
  }
  return owner;
}

export { desktopOwner };
