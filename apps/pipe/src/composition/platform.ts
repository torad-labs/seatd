import type { ContainmentMembership, Membership } from "@seatd/host/containment-membership.port";
import { darwinExecInPlace } from "@seatd/host/darwin/exec-in-place.adapter";
import { createFlockPathLease } from "@seatd/host/darwin/flock-path-lease.adapter";
import { createDarwinHostFacts } from "@seatd/host/darwin/host-facts.adapter";
import { openDarwinProcessEvents } from "@seatd/host/darwin/process-events.adapter";
import { createDarwinProcessFacts } from "@seatd/host/darwin/process-facts.adapter";
import type { ExecInPlace } from "@seatd/host/exec-in-place.port";
import type { HostFacts } from "@seatd/host/host-facts.port";
import { type HostPlatform, hostPlatformOf } from "@seatd/host/host-platform";
import { createAbstractPathLease } from "@seatd/host/linux/abstract-path-lease.adapter";
import { createCgroupMembership } from "@seatd/host/linux/cgroup-membership.adapter";
import { linuxExecInPlace } from "@seatd/host/linux/exec-in-place.adapter";
import { createLinuxHostFacts } from "@seatd/host/linux/host-facts.adapter";
import { openLinuxProcessEvents } from "@seatd/host/linux/process-events.adapter";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import { TerminalView } from "@seatd/host/linux/terminal-view.adapter";
import type { PathLease } from "@seatd/host/path-lease.port";
import { createProcessSignals } from "@seatd/host/posix/process-signals.adapter";
import type { ProcessEvents } from "@seatd/host/process-events.port";
import type { ProcessFacts, Read } from "@seatd/host/process-facts.port";
import type { ProcessSignals } from "@seatd/host/process-signals.port";
import { createSessionMembership } from "@seatd/host/session-membership";
import { signalNumbersOf } from "@seatd/host/signal-numbers";
import { type ArrivalForm, ownFormOf } from "../acp/acp-launch-identity.policy.ts";
import type { LauncherIdentity } from "../acp/acp-launcher-identity.policy.ts";
import { createPipeEscapeDeps } from "../pipe/pipe-escape.adapter.ts";
import { createPipeEscape, type PipeEscape } from "../pipe/pipe-escape.service.ts";
import { type ExecFailureExit, runPipeExec } from "../pipe/pipe-exec.adapter.ts";
import { ownGroupOf } from "../pipe/pipe-own-group.service.ts";
import type { OwnGroup, PipeHost } from "../pipe/pipe-run.types.ts";
import { signalExitOf } from "../pipe/pipe-signals.policy.ts";

/** How this platform replaces a process with another; where seatd does not run, nothing is replaced. */
function execInPlaceHere(): ExecInPlace {
  const platform = hostPlatformOf(process.platform);
  if (platform === "darwin") {
    return darwinExecInPlace;
  }
  if (platform === "linux") {
    return linuxExecInPlace;
  }
  return (): string => "ENOSYS";
}

/** `seatd-pipe --exec ARGS`: becomes the program, or says why it could not. */
function runExecCommand(args: readonly string[]): ExecFailureExit {
  return runPipeExec(args, execInPlaceHere());
}

/** Who is in a containment on `platform`: the cgroup on Linux, the placement variable and its evidence on macOS. */
function membershipOn(platform: HostPlatform): ContainmentMembership {
  if (platform === "linux") {
    return createCgroupMembership();
  }
  return createSessionMembership({ facts: createDarwinProcessFacts() });
}

/**
 * The Linux no-new-privileges escape for this launch: the platform is read here, once, and handed on as a fact with
 * the host's signal exits, so the escape exists on Linux alone and the darwin path never reads `/proc` or looks for a
 * user bus. Where the platform is neither seatd runs on,
 * Linux's numbers stand in, as in `pipeHost`, and the escape never uses them.
 */
function pipeEscape(): PipeEscape {
  const platform = hostPlatformOf(process.platform);
  const signals = signalNumbersOf(platform ?? "linux");
  return createPipeEscape(
    createPipeEscapeDeps({
      isLinux: platform === "linux",
      signals: hostSignals(),
      signalExit: (signal: string): number => signalExitOf(signals, signal),
    }),
  );
}

/** This process's pid on Linux, so it names itself through `/proc/<pid>/exe`; undefined elsewhere. */
function hostLinuxPid(): number | undefined {
  if (hostPlatformOf(process.platform) === "linux") {
    return process.pid;
  }
  return undefined;
}

/**
 * The host `seatd-pipe` runs on, read once at its start and nowhere else (.dev/plans/macos-support, milestones 01 and
 * 07): whether a process is in the containment its plan named, asked of the platform's ContainmentMembership as the
 * daemon asks it, and the platform's signal numbers: the cgroup on Linux, and on macOS session membership's evidence
 * over libproc's facts (milestone 10), which a launch with no wrapper, all a Mac makes, never asks. On a platform
 * seatd does not run on the program still runs, as the launcher always runs it: the host says nothing of its
 * containment, and Linux's signal numbers stand in, which hold for the four the launcher sends on (POSIX fixes them).
 */
function pipeHost(): PipeHost {
  const platform = hostPlatformOf(process.platform);
  if (platform === undefined) {
    return { membershipOf: () => "unknown", signals: signalNumbersOf("linux") };
  }
  const membership = membershipOn(platform);
  const linuxLauncherPid = hostLinuxPid();
  const pathLease = hostFolderLease();
  return {
    membershipOf: (scope: string, pid: number): Membership =>
      membership.membership({ id: scope, leader: pid }, pid),
    signals: signalNumbersOf(platform),
    processes: hostProcesses(),
    ownGroup: hostOwnGroup(),
    openProcessEvents: ownProcessEvents,
    launcher: ownIdentity(),
    ...(linuxLauncherPid !== undefined && { linuxLauncherPid }),
    ...(pathLease !== undefined && { pathLease }),
  };
}

let cachedProcessFacts: { readonly platform: HostPlatform; readonly facts: ProcessFacts } | undefined;
let cachedPidDomain: string | undefined;

function hostProcessFacts(): { readonly platform: HostPlatform; readonly facts: ProcessFacts } | undefined {
  if (cachedProcessFacts !== undefined) {
    return cachedProcessFacts;
  }
  const platform = hostPlatformOf(process.platform);
  if (platform === "linux") {
    cachedProcessFacts = { platform, facts: createLinuxProcessFacts() };
  } else if (platform === "darwin") {
    cachedProcessFacts = { platform, facts: createDarwinProcessFacts() };
  }
  return cachedProcessFacts;
}

/**
 * This process as the host knows it: its pid and the start the host keeps for it, which name this life of the pid
 * and no other. None where the host does not answer for it.
 */
function ownIdentity(): LauncherIdentity | undefined {
  const read = hostProcessFacts()?.facts.identity(process.pid);
  if (read?.kind !== "known") {
    return undefined;
  }
  return { pid: process.pid, start: read.value.start };
}

/**
 * The host's process reads, for a caller that must know which life of a pid a process is before it acts on it (a
 * command stop, `acp-command-stop.adapter.ts`); none on a platform seatd does not run on, where nothing is verified.
 */
function hostProcesses(): ProcessFacts | undefined {
  return hostProcessFacts()?.facts;
}

/** Facts of a host seatd does not run on: no life of any pid can be read, so none is ever acted on by its number. */
const NOT_READ: Read<never> = {
  kind: "unreadable",
  reason: "seatd does not read processes on this platform",
};

const NO_FACTS: Pick<ProcessFacts, "fact" | "identity" | "inGroup"> = {
  fact: (): Read<never> => NOT_READ,
  identity: (): Read<never> => NOT_READ,
  inGroup: (): Read<never> => NOT_READ,
};

/** What this host tells a process of the machine's processes. */
function ownProcessEvents(): ProcessEvents | undefined {
  const host = hostProcessFacts();
  if (host?.platform === "linux") {
    return openLinuxProcessEvents(host.facts);
  }
  if (host?.platform === "darwin") {
    return openDarwinProcessEvents(host.facts);
  }
  return undefined;
}

let cachedSignals: ProcessSignals | undefined;

/**
 * Presence and signals by the life of a pid (`ProcessSignals`), the one way `seatd-pipe` asks whether a process is
 * there or signals one by its number. Where the host's facts are not read, a pid's life never is, so nothing is
 * signalled by number and a process is never found alive by it.
 */
function hostSignals(): ProcessSignals {
  cachedSignals ??= createProcessSignals({ facts: hostProcessFacts()?.facts ?? NO_FACTS });
  return cachedSignals;
}

/** The process group this launcher leads; none when it is in its starter's, or where the host does not say. */
function hostOwnGroup(): OwnGroup | undefined {
  const facts = hostProcesses();
  if (facts === undefined) {
    return undefined;
  }
  return ownGroupOf({
    pid: process.pid,
    facts,
    signals: hostSignals(),
    sleep: (ms: number) => Bun.sleep(ms),
  });
}

/**
 * Presence and signals over the facts a caller already reads a process by, so the life it verified and the life a
 * signal is checked against are read the same way (a command stop's, `acp-command-stop.adapter.ts`).
 */
function signalsOver(facts: Pick<ProcessFacts, "fact" | "identity" | "inGroup">): ProcessSignals {
  return createProcessSignals({ facts });
}

/** What this host says of itself; none on a platform seatd does not run on. */
function hostFacts(): HostFacts | undefined {
  const platform = hostPlatformOf(process.platform);
  if (platform === "linux") {
    return createLinuxHostFacts();
  }
  if (platform === "darwin") {
    return createDarwinHostFacts();
  }
  return undefined;
}

/** Returns the host's PID namespace domain (`HostFacts.pidDomain`) for Claude session records. */
function hostPidDomain(): string | undefined {
  cachedPidDomain ??= hostFacts()?.pidDomain();
  return cachedPidDomain;
}

/**
 * The identity of this boot of the machine (`HostFacts.bootId`), which tells a process start counted from one boot
 * from the same count after another; none where the host does not say.
 */
function hostBootId(): string | undefined {
  return hostFacts()?.bootId();
}

/** The abstract name a launch witness folder's lease is held under on Linux, before the digest of its path. */
const FOLDER_LEASE_PREFIX = "seatd-pipe-folder-";

/**
 * The lease one translator holds on a launch witness's folder for as long as it may write to it,
 * given back by the host when the translator ends; none on a platform seatd does
 * not run on, where no folder outlives its connection.
 */
function hostFolderLease(): PathLease | undefined {
  const platform = hostPlatformOf(process.platform);
  if (platform === "linux") {
    return createAbstractPathLease({ prefix: FOLDER_LEASE_PREFIX });
  }
  if (platform === "darwin") {
    return createFlockPathLease();
  }
  return undefined;
}

/** The form this host writes a process's start in (`ownFormOf`); none on a platform seatd does not run on. */
function hostStartForm(): ArrivalForm | undefined {
  return ownFormOf(hostPlatformOf(process.platform) ?? "");
}

/** Reads `pid`'s recorded process start in Claude Code's platform format (Linux ticks, macOS UTC ctime). */
function readProcStart(pid: number): Promise<string | undefined> {
  const host = hostProcessFacts();
  const identity = host?.facts.identity(pid);
  if (host === undefined || identity?.kind !== "known") {
    return Promise.resolve(undefined);
  }
  if (host.platform === "darwin") {
    return Promise.resolve(host.facts.startAs(identity.value.start, "utc-ctime-seconds"));
  }
  return Promise.resolve(identity.value.start);
}

/**
 * Whether a directory's watcher hears of a write inside a file there: Linux's `inotify` tells of it, macOS's `kqueue`
 * only of entries made, removed or renamed. The `agy` mirror wakes on those writes where it can, and keeps its clock
 * where it cannot.
 */
function hostWatchesSeeWrites(): boolean {
  return hostPlatformOf(process.platform) === "linux";
}

function NativeTerminal(options: ConstructorParameters<typeof TerminalView>[0]): TerminalView {
  return new TerminalView(options);
}

export {
  hostBootId,
  hostFolderLease,
  hostLinuxPid,
  hostPidDomain,
  hostProcesses,
  hostSignals,
  hostStartForm,
  hostWatchesSeeWrites,
  NativeTerminal,
  pipeEscape,
  pipeHost,
  readProcStart,
  runExecCommand,
  signalsOver,
};
