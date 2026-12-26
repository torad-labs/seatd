import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { SocketPeer } from "@seatd/host/socket-peer.port";
import type { LauncherBinding } from "#kernel/launcher.repository.ts";

function matchesLife(peer: SocketPeer, binding: LauncherBinding): boolean {
  switch (peer.kind) {
    case "exited":
      return false;
    case "unknown":
      return binding.launcherPid === null;
    case "numeric":
      return binding.launcherStart === null && binding.launcherPid === peer.pid;
    case "live":
      return (
        binding.launcherPid === peer.identity.pid &&
        binding.launcherStart === peer.identity.start &&
        binding.launcherVersion === (peer.version ?? null)
      );
    default: {
      const unreachable: never = peer;
      throw new Error(`unknown socket peer ${unreachable}`);
    }
  }
}

function registration(seat: string, secret: string, peer: SocketPeer): LauncherBinding {
  let launcherPid: number | null = null;
  let launcherStart: string | null = null;
  let launcherVersion: number | null = null;
  if (peer.kind === "live") {
    launcherPid = peer.identity.pid;
    launcherStart = peer.identity.start;
    launcherVersion = peer.version ?? null;
  } else if (peer.kind === "numeric") {
    launcherPid = peer.pid;
  }
  return {
    seat,
    secret,
    generation: 0,
    tokenDigest: "",
    scope: null,
    childPid: null,
    childStart: null,
    launcherPid,
    launcherStart,
    launcherVersion,
  };
}

function childOf(
  facts: ProcessFacts,
  binding: LauncherBinding,
  pid: number,
  generation: number,
): LauncherBinding | undefined {
  const child = facts.identity(pid);
  if (
    child.kind !== "known" ||
    (binding.launcherPid !== null && child.value.parent !== binding.launcherPid)
  ) {
    return undefined;
  }
  if (
    generation === binding.generation &&
    binding.childPid !== null &&
    (binding.childPid !== pid || binding.childStart !== child.value.start)
  ) {
    return undefined;
  }
  return { ...binding, childPid: pid, childStart: child.value.start, generation };
}

export { childOf, matchesLife, registration };
