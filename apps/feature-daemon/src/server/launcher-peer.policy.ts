import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { SocketPeer } from "@seatd/host/socket-peer.port";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { adoptionOf } from "@seatd/protocol/launcher-proof";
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
  return { ...binding, isReplacing: false, childPid: pid, childStart: child.value.start, generation };
}

type Operation = "register" | "input" | "report" | "meter";
function nextBinding(
  binding: LauncherBinding,
  facts: ProcessFacts,
  operation: Operation,
  args: JsonObject,
): LauncherBinding | undefined {
  const generation = args.launcherGeneration;
  const adopt = adoptionOf(args);
  if (
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation < binding.generation
  ) {
    return undefined;
  }
  if (operation === "register" && adopt !== undefined) {
    if (
      (adopt.scope ?? null) !== binding.scope ||
      generation !== (adopt.replacement ?? 0) ||
      typeof adopt.pid !== "number"
    ) {
      return undefined;
    }
    return childOf(facts, binding, adopt.pid, generation);
  }
  if (operation === "report" && args.event === "replaced" && typeof args.pid === "number") {
    if (generation !== args.replacement || generation > binding.generation + 1) {
      return undefined;
    }
    return childOf(facts, binding, args.pid, generation);
  }
  return currentChild(binding, facts, operation, { args, generation });
}
function currentChild(
  binding: LauncherBinding,
  facts: ProcessFacts,
  operation: Operation,
  { args, generation }: { args: JsonObject; generation: number },
): LauncherBinding | undefined {
  if (generation !== binding.generation) {
    return undefined;
  }
  if (operation === "report" && args.event === "started" && typeof args.pid === "number") {
    // A very short-lived child may have already exited before its start report. It cannot be adopted then.
    if (facts.identity(args.pid).kind === "absent" && binding.childPid === null) {
      return { ...binding, childPid: args.pid };
    }
    return childOf(facts, binding, args.pid, generation);
  }
  if (operation === "report" && args.event === "replacing") {
    return { ...binding, isReplacing: true };
  }
  if (operation === "meter" && args.pid !== binding.childPid) {
    return undefined;
  }
  return binding;
}

function isCurrent(current: LauncherBinding | undefined, bound: LauncherBinding): boolean {
  return (
    current?.secret === bound.secret &&
    current.generation === bound.generation &&
    current.isReplacing === bound.isReplacing &&
    current.childPid === bound.childPid &&
    current.childStart === bound.childStart
  );
}

export { isCurrent, matchesLife, nextBinding, type Operation, registration };
