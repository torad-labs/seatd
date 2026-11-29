import { type HostPlatform, hostPlatformOf } from "@seatd/host/host-platform";

/** The runtime's name for the platform, as `seatd version --json` reports it, whether or not seatd runs on it. */
function hostPlatformName(): string {
  return process.platform;
}

/** The platform seatd runs on here, or undefined on one it does not: what `seatd doctor` tailors its advice to. */
function hostPlatform(): HostPlatform | undefined {
  return hostPlatformOf(process.platform);
}

export { hostPlatform, hostPlatformName };
