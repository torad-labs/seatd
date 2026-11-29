/*
 * The operating systems seatd runs on (.dev/plans/macos-support, milestone 01). What differs between them sits behind
 * a contract in this package, and each app's composition root reads the platform once, in its
 * `composition/platform.ts`, and picks the adapters for it. Nothing else asks which platform this is.
 */

/** `sun_path`'s size on each platform, the terminating NUL included (Linux's un.h; macOS's sys/un.h). */
const SUN_PATH_BYTES: Readonly<Record<HostPlatform, number>> = { linux: 108, darwin: 104 };

/** A platform seatd runs on. */
export type HostPlatform = "linux" | "darwin";

/** The platform a name such as the runtime's platform name gives, or undefined for one seatd does not run on. */
export function hostPlatformOf(name: string): HostPlatform | undefined {
  if (name === "linux" || name === "darwin") {
    return name;
  }
  return undefined;
}

/**
 * The longest socket path the platform binds, in bytes, not counting the terminating NUL: 107 on Linux, 103 on macOS.
 * Bun binds a longer path through its folder when the base name is short, but no other client can reach it there
 * (measured with Bun 1.4.5 on Linux and 1.4.3 on macOS, .dev/plans/macos-support, milestone 05), so seatd refuses
 * one before anything binds.
 */
export function socketPathBytesOf(platform: HostPlatform): number {
  return SUN_PATH_BYTES[platform] - 1;
}

/**
 * The platforms on which a daemon, a holder and a seat can be started: both, since the macOS plan's milestone 13. A
 * test that starts a whole daemon, holder or seat registers here (`testsOn(SEATED_PLATFORMS, …)`), so a platform added
 * to seatd turns them on there by being listed.
 */
export const SEATED_PLATFORMS: readonly HostPlatform[] = ["linux", "darwin"];
