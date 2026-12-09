import { type HostPlatform, hostPlatformOf } from "@seatd/host/host-platform";
import { releasePlatformOf } from "../upgrade/release-assets.policy.ts";

/** The runtime's name for the platform, as `seatd version --json` reports it, whether or not seatd runs on it. */
function hostPlatformName(): string {
  return process.platform;
}

/** The platform seatd runs on here, or undefined on one it does not: what `seatd doctor` tailors its advice to. */
function hostPlatform(): HostPlatform | undefined {
  return hostPlatformOf(process.platform);
}

/** The platform a release archive names for this host, such as linux-x86_64; undefined where none is built. */
function releasePlatform(): string | undefined {
  return releasePlatformOf(process.platform, process.arch);
}

export { hostPlatform, hostPlatformName, releasePlatform };
