import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import { createFlockLease } from "@seatd/host/darwin/flock-lease.adapter";
import { createDarwinHostFacts } from "@seatd/host/darwin/host-facts.adapter";
import { createLaunchdService, launchdManagerOf } from "@seatd/host/darwin/launchd-service.adapter";
import { openDarwinProcessEvents } from "@seatd/host/darwin/process-events.adapter";
import { createDarwinProcessFacts } from "@seatd/host/darwin/process-facts.adapter";
import type { HostFacts } from "@seatd/host/host-facts.port";
import { type HostPlatform, hostPlatformOf } from "@seatd/host/host-platform";
import type { HostService, ServiceManager } from "@seatd/host/host-service.port";
import { createAbstractSocketLease } from "@seatd/host/linux/abstract-socket-lease.adapter";
import { createCgroupMembership } from "@seatd/host/linux/cgroup-membership.adapter";
import { createLinuxHostFacts } from "@seatd/host/linux/host-facts.adapter";
import { openLinuxProcessEvents } from "@seatd/host/linux/process-events.adapter";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import { createSdNotifyService, systemdManagerOf } from "@seatd/host/linux/sd-notify.adapter";
import type { ProcessEvents } from "@seatd/host/process-events.port";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { createSessionMembership } from "@seatd/host/session-membership";
import type { SocketLease } from "@seatd/host/socket-lease.port";

/**
 * The daemon's lease names, before the digest of its socket's path, in the order they are bound: the one every daemon
 * before 10e takes, so an old and a new daemon exclude each other, then seatd's own (docs/cli-reference.md section 4).
 */
const DAEMON_LEASE_PREFIXES: readonly string[] = ["torad-seatd-", "seatd-lease-"];
/** The labels the daemon's and the holder's launchd jobs are loaded under (milestone 15's plists). */
const DAEMON_LAUNCHD_LABEL = "ai.torad.seatd";
const HOLDER_LAUNCHD_LABEL = "ai.torad.seatd-holder";

/** What the service manager is told through: the process's environment as it set it, the pid, and the budget. */
export interface ServiceStart {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly pid: number;
  /** How long a full notification queue is retried, in ms; absent, the adapter's own budget. */
  readonly notificationTimeoutMs?: number | undefined;
}

/**
 * The host the daemon runs on, as its platform gives it: how it reads processes (what it says of each, who is in a
 * seat's containment), the machine's facts, the one-daemon lease, and the service manager.
 */
export interface PlatformHost {
  /** Which platform this is, which composition/containment.ts picks the seats' containment for. */
  readonly platform: HostPlatform;
  readonly facts: ProcessFacts;
  readonly membership: ContainmentMembership;
  /** The machine's processes as they start and end, or undefined where it tells this user nothing. */
  processEvents(lost: (reason: string) => void): ProcessEvents | undefined;
  readonly machine: HostFacts;
  readonly lease: SocketLease;
  /** What a daemon the service manager runs says first when it finds no holder: the holder's job, and its state. */
  readonly holderMissing: string;
  /** Whether a service manager runs the daemon, and its variables, known from the environment alone. */
  managerOf(env: Readonly<Record<string, string | undefined>>): ServiceManager;
  /** The service manager's side of the daemon, told through `start`. */
  serviceOf(start: ServiceStart): HostService;
}

/**
 * What a managed daemon that finds no holder says first, in the service manager's own words: systemd's unit is not
 * running; launchd's job is not loaded, with the line that loads it from where milestone 15 installs its plist.
 */
export function holderMissingOf(platform: HostPlatform, uid: number): string {
  if (platform === "linux") {
    return "seatd-holder.service is not running";
  }
  const plist = `~/Library/LaunchAgents/${HOLDER_LAUNCHD_LABEL}.plist`;
  return `${HOLDER_LAUNCHD_LABEL} is not loaded (\`launchctl bootstrap gui/${uid} ${plist}\` loads it)`;
}

/**
 * The host the `--seat-reader` child reads processes through: matches the daemon's containment mode so a Linux daemon
 * running in session-containment fallback reads `SEATD_SCOPE` placement variables instead of absent cgroups.
 */
export function seatReaderHost(containment?: "cgroup" | "session"): {
  readonly facts: ProcessFacts;
  readonly membership: ContainmentMembership;
} {
  const host = platformHost();
  if (containment === "session" && host.platform === "linux") {
    return { facts: host.facts, membership: createSessionMembership({ facts: host.facts }) };
  }
  return host;
}

/**
 * The host for the platform the daemon runs on, read once at its start and nowhere else (.dev/plans/macos-support,
 * milestones 01 to 05). The daemon and its seat reader each build theirs here. On macOS the process reads are
 * libproc's (milestone 09), built first so that a macOS whose structures moved stops the daemon with the layout
 * canary's own line; the service is launchd's job `ai.torad.seatd` with its kernel-alarm watchdog, the lease a lock
 * file beside the socket, the machine's facts sysctl's (12), and who is in a seat's containment is session
 * membership's evidence over those facts (10), since macOS keeps no grouping of a seat's processes.
 */
export function platformHost(): PlatformHost {
  const platform = hostPlatformOf(process.platform);
  if (platform === "linux") {
    const facts = createLinuxProcessFacts();
    return {
      platform,
      facts,
      processEvents: (lost: (reason: string) => void) => openLinuxProcessEvents(facts, lost),
      membership: createCgroupMembership(),
      machine: createLinuxHostFacts(),
      lease: createAbstractSocketLease({ prefixes: DAEMON_LEASE_PREFIXES }),
      holderMissing: holderMissingOf(platform, process.getuid?.() ?? 0),
      managerOf: systemdManagerOf,
      serviceOf: createSdNotifyService,
    };
  }
  if (platform === "darwin") {
    const facts = createDarwinProcessFacts();
    return {
      platform,
      facts,
      membership: createSessionMembership({ facts }),
      processEvents: () => openDarwinProcessEvents(facts),
      machine: createDarwinHostFacts(),
      lease: createFlockLease(),
      holderMissing: holderMissingOf(platform, process.getuid?.() ?? 0),
      managerOf: (env: Readonly<Record<string, string | undefined>>): ServiceManager =>
        launchdManagerOf(env, DAEMON_LAUNCHD_LABEL),
      serviceOf: (start: ServiceStart): HostService =>
        createLaunchdService({ env: start.env, label: DAEMON_LAUNCHD_LABEL }),
    };
  }
  throw new Error(`seatd's daemon runs on Linux and macOS, and this is ${process.platform}`);
}
