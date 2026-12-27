import { createFlockLease } from "@seatd/host/darwin/flock-lease.adapter";
import { createLaunchdService } from "@seatd/host/darwin/launchd-service.adapter";
import { createDarwinProcessFacts } from "@seatd/host/darwin/process-facts.adapter";
import { darwinPeerInspector } from "@seatd/host/darwin/socket-peer.adapter";
import { type HostPlatform, hostPlatformOf } from "@seatd/host/host-platform";
import type { HostService } from "@seatd/host/host-service.port";
import { createAbstractSocketLease } from "@seatd/host/linux/abstract-socket-lease.adapter";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import { createSdNotifyService } from "@seatd/host/linux/sd-notify.adapter";
import { linuxPeerInspector } from "@seatd/host/linux/socket-peer.adapter";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { SocketLease } from "@seatd/host/socket-lease.port";
import type { InspectPeer } from "@seatd/host/socket-peer.port";
import { createProcfsTerminalEvidence } from "#adapters/procfs-terminal/terminal-evidence.adapter.ts";
import type { TerminalEvidence } from "#features/terminals/terminal-evidence.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";

/** The holder's lease name, before the digest of its socket's path: its own, apart from the daemon's two. */
const HOLDER_LEASE_PREFIX = "seatd-holder-lease-";
/** The label the holder's launchd job is loaded under (milestone 15's plist), which launchd sets as XPC_SERVICE_NAME. */
const HOLDER_LAUNCHD_LABEL = "ai.torad.seatd-holder";

/**
 * The platform the holder runs on, read once at its start and nowhere else (.dev/plans/macos-support, milestone 01):
 * the root picks the adapters for it. A platform seatd does not run on stops the start with one plain line.
 */
export function hostPlatform(): Result<HostPlatform, string> {
  const platform = hostPlatformOf(process.platform);
  if (platform === undefined) {
    return err(`seatd runs on Linux and macOS; this is ${process.platform}`);
  }
  return ok(platform);
}

/**
 * What the holder can prove about its terminals on `platform` (milestone 06). Linux proves an input wait from its
 * process table. macOS shows no unprivileged process what another waits on, so a holder there is given none and
 * offers no proof.
 */
export function terminalEvidence(platform: HostPlatform): TerminalEvidence | undefined {
  if (platform === "linux") {
    return createProcfsTerminalEvidence({ facts: createLinuxProcessFacts() });
  }
  return undefined;
}

/** How the holder tells its service manager it is ready and stopping, and how it is the one holder of its root. */
export interface HolderHost {
  readonly service: HostService;
  readonly lease: SocketLease;
}

/**
 * The service manager and the socket lease on `platform` (milestones 05 and 12): systemd's notifications and abstract
 * names on Linux, launchd's job and a lock file beside the socket on macOS.
 */
export function holderHost(
  platform: HostPlatform,
  start: { readonly env: Readonly<Record<string, string | undefined>>; readonly pid: number },
): Result<HolderHost, string> {
  if (platform === "linux") {
    return ok({
      service: createSdNotifyService({ env: start.env, pid: start.pid }),
      lease: createAbstractSocketLease({ prefixes: [HOLDER_LEASE_PREFIX] }),
    });
  }
  return ok({
    service: createLaunchdService({ env: start.env, label: HOLDER_LAUNCHD_LABEL }),
    lease: createFlockLease(),
  });
}

export function holderInspector(platform: HostPlatform): {
  readonly inspect: InspectPeer;
  readonly facts: ProcessFacts;
} {
  if (platform === "linux") {
    const facts = createLinuxProcessFacts();
    return { facts, inspect: linuxPeerInspector(facts) };
  }
  const facts = createDarwinProcessFacts();
  return { facts, inspect: darwinPeerInspector(facts) };
}
