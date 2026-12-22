import { fullFsync } from "@seatd/host/darwin/libsystem";
import { createDarwinProcessFacts } from "@seatd/host/darwin/process-facts.adapter";
import { type HostPlatform, hostPlatformOf } from "@seatd/host/host-platform";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { DiskFlush } from "../adapters/host-files/durable-files.adapter.ts";
import { releasePlatformOf } from "../upgrade/release-assets.policy.ts";

/** The runtime's name for the platform, as `seatd version --json` reports it, whether or not seatd runs on it. */
function hostPlatformName(): string {
  return process.platform;
}

/** The platform seatd runs on here, or undefined on one it does not: what `seatd doctor` tailors its advice to. */
function hostPlatform(): HostPlatform | undefined {
  return hostPlatformOf(process.platform);
}

/** The platform a release archive names for this build, such as linux-x86_64; undefined where none is built. */
function builtPlatform(): string | undefined {
  return releasePlatformOf(process.platform, process.arch);
}

/**
 * The platform a release archive names for this machine. It is this build's own, but for an Intel build on a Mac with
 * Apple silicon: Rosetta 2 tells the program it is on an Intel Mac, and the machine's own archive is the arm64 one.
 */
function releasePlatform(): string | undefined {
  if (process.arch === "x64" && isTranslated()) {
    return releasePlatformOf(process.platform, "arm64");
  }
  return builtPlatform();
}

/** Whether this process is an Intel program Rosetta 2 runs on Apple silicon. */
function isTranslated(): boolean {
  return hostPlatform() === "darwin" && processFacts()?.isTranslated?.(process.pid) === true;
}

/**
 * What reaches the disk itself after an fsync here: macOS's F_FULLFSYNC, as fsync there stops at the drive's cache; on
 * Linux, where fsync reaches the disk, nothing more. The first F_FULLFSYNC a filesystem refuses is kept for the notice.
 */
function diskFlush(): DiskFlush | undefined {
  if (hostPlatform() !== "darwin") {
    return undefined;
  }
  let refused: number | undefined;
  return {
    flush: (descriptor: number): void => {
      const done = fullFsync(descriptor);
      if (!done.ok) {
        refused ??= done.error;
      }
    },
    notice: (): string | undefined => {
      if (refused === undefined) {
        return undefined;
      }
      return `this filesystem refused F_FULLFSYNC (errno ${refused}), so the upgrade's files were flushed with fsync alone and a power cut now could still lose the latest of them`;
    },
  };
}

/** What this host says about its processes, which `seatd upgrade` reads for the databases seatd's daemons hold open. */
function processFacts(): ProcessFacts | undefined {
  const platform = hostPlatform();
  if (platform === "linux") {
    return createLinuxProcessFacts();
  }
  if (platform === "darwin") {
    return createDarwinProcessFacts();
  }
  return undefined;
}

export { builtPlatform, diskFlush, hostPlatform, hostPlatformName, processFacts, releasePlatform };
