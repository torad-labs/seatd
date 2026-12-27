import { tokenDigest } from "@seatd/host/private-channel";
import type { ProcessFacts, ProcessIdentity } from "@seatd/host/process-facts.port";
import type { SocketPeer } from "@seatd/host/socket-peer.port";
import type { IdSource } from "#kernel/id-source.port.ts";
import type {
  LauncherBinding,
  LauncherRepository,
  LaunchLineage,
  RealmReference,
  SenderEvidence,
} from "#kernel/launcher.repository.ts";
import type { Principal } from "#kernel/principal.ts";

interface LaunchControl {
  readonly bindings: LauncherRepository;
  readonly facts: ProcessFacts;
  readonly ids: IdSource;
  readonly boot: string | null;
  isScopedToken?(token: string): boolean;
  tokenBinding?(token: string): LauncherBinding | undefined;
  /** Resolves parent-directory symlinks on absolute paths for K2 workspace confinement. */
  resolvePath?(path: string): string | undefined;
}

interface PeerSource {
  readonly connector?: SocketPeer;
  inspect?(): SocketPeer;
}

type PeerControl = Pick<LaunchControl, "bindings" | "facts">;
type Origin = LauncherBinding | "outside" | "unresolved";
const MAX_PARENTS = 32;

function lifeOf(source: PeerSource): ProcessIdentity | undefined {
  const { connector } = source;
  const now = source.inspect?.();
  if (connector?.kind !== "live" || now?.kind !== "live") {
    return undefined;
  }
  if (
    connector.identity.pid !== now.identity.pid ||
    connector.identity.start !== now.identity.start ||
    connector.version !== now.version
  ) {
    return undefined;
  }
  return now.identity;
}

function recorded(control: LaunchControl, life: ProcessIdentity): Origin {
  const matches = control.bindings
    .forPid(life.pid)
    .filter((binding) => binding.childPid === life.pid && binding.childStart === life.start);
  const [first] = matches;
  if (first === undefined) {
    return "outside";
  }
  if (matches.length !== 1 || first.lineage === undefined || first.lineage.boot !== control.boot) {
    return "unresolved";
  }
  return first;
}

/** Recheck every observed edge before accepting a process walk. Placement and display names are not identity. */
function walk(
  control: PeerControl,
  peer: ProcessIdentity,
  visit: (life: ProcessIdentity, isAncestor: boolean) => Origin,
): Origin {
  const walked: ProcessIdentity[] = [];
  let current = peer;
  let result: Origin = "unresolved";
  while (walked.length < MAX_PARENTS) {
    walked.push(current);
    const found = visit(current, walked.length > 1);
    if (found !== "outside" || current.parent <= 1) {
      result = found;
      break;
    }
    const parent = control.facts.identity(current.parent);
    if (parent.kind !== "known") {
      return "unresolved";
    }
    current = parent.value;
  }
  for (const life of walked.reverse()) {
    const now = control.facts.identity(life.pid);
    if (now.kind !== "known" || now.value.start !== life.start || now.value.parent !== life.parent) {
      return "unresolved";
    }
  }
  return result;
}

function originOf(control: LaunchControl, peer: ProcessIdentity): Origin {
  return walk(control, peer, (current, isAncestor) => {
    const { pid, start } = current;
    // A planned child can open the daemon socket before its launcher's start report arrives.
    if (
      isAncestor &&
      control.bindings
        .forPid(pid)
        .some(
          (row) =>
            (row.childPid === null || row.isReplacing === true) &&
            row.launcherPid === pid &&
            row.launcherStart === start &&
            row.lineage?.boot === control.boot,
        )
    ) {
      return "unresolved";
    }
    return recorded(control, current);
  });
}

function senderPeer(control: LaunchControl, source: PeerSource): SenderEvidence | undefined {
  const peer = lifeOf(source);
  if (peer === undefined) {
    return undefined;
  }
  const found = originOf(control, peer);
  const evidence = { pid: peer.pid, start: peer.start };
  if (typeof found === "string" || found.lineage === undefined) {
    return evidence;
  }
  const { launch, realm, child } = found.lineage;
  return { ...evidence, launch, realm, child, generation: found.generation };
}

/** An unidentifiable connector cannot be distinguished from a running scoped receiver. */
function hasScopedReceiver(control: LaunchControl): boolean {
  return control.bindings.scoped().some((row) => {
    const boot = row.lineage?.boot;
    if (boot !== undefined && boot !== null && control.boot !== null && boot !== control.boot) {
      return false;
    }
    return (
      mayRun(control, row.launcherPid, row.launcherStart) || mayRun(control, row.childPid, row.childStart)
    );
  });
}

function mayRun(control: LaunchControl, pid: number | null, start: string | null): boolean {
  if (pid === null) {
    return false;
  }
  const life = control.facts.identity(pid);
  return (
    life.kind === "unreadable" || (life.kind === "known" && (start === null || life.value.start === start))
  );
}

function scopedBinding(control: PeerControl, { pid, start }: ProcessIdentity): LauncherBinding | undefined {
  return control.bindings
    .forPid(pid)
    .find(
      (row) =>
        (row.managedSource !== undefined || row.realmPolicy !== undefined) &&
        ((row.launcherPid === pid && row.launcherStart === start) ||
          (row.childPid === pid && row.childStart === start)),
    );
}

function scopedPeerBinding(
  control: LaunchControl,
  source: PeerSource,
): LauncherBinding | "unresolved" | undefined {
  const peer = lifeOf(source);
  if (peer === undefined) {
    if (hasScopedReceiver(control)) {
      return "unresolved";
    }
    return undefined;
  }
  const origin = walk(control, peer, (life) => scopedBinding(control, life) ?? "outside");
  if (origin === "unresolved") {
    if (hasScopedReceiver(control)) {
      return "unresolved";
    }
    return undefined;
  }
  if (origin === "outside") {
    return undefined;
  }
  return origin;
}

/** A forwarding host supplies only the observed life. Resolve and recheck every edge here. */
function allowsPeer(control: PeerControl, pid: number, start: string): boolean {
  const peer = control.facts.identity(pid);
  if (peer.kind !== "known" || peer.value.start !== start) {
    return false;
  }
  return walk(control, peer.value, (life) => scopedBinding(control, life) ?? "outside") === "outside";
}

/** Check the connecting process, independently of the credential it presents. */
function isScopedPeer(control: LaunchControl, source: PeerSource): boolean {
  const peer = lifeOf(source);
  if (peer === undefined) {
    return hasScopedReceiver(control);
  }
  const origin = walk(control, peer, (life) => scopedBinding(control, life) ?? "outside");
  if (origin === "unresolved") {
    return hasScopedReceiver(control);
  }
  return origin !== "outside";
}

function isOwnerPeer(control: LaunchControl, source: PeerSource): boolean {
  const peer = lifeOf(source);
  return peer !== undefined && originOf(control, peer) === "outside";
}

async function newLineage(
  control: LaunchControl,
  source: PeerSource,
  { principal, credential }: { principal: Principal; credential: string | undefined },
): Promise<LaunchLineage> {
  const peer = lifeOf(source);
  let parent: RealmReference | null = null;
  if (peer !== undefined) {
    const found = originOf(control, peer);
    if (typeof found !== "string") {
      parent = found.lineage?.realm ?? null;
    }
  }
  if (parent === null && principal.kind === "seat" && credential !== undefined) {
    const digest = await tokenDigest(credential);
    const binding = control.bindings.get(principal.seat);
    if (
      binding !== undefined &&
      control.boot !== null &&
      binding.lineage?.boot === control.boot &&
      binding.tokenDigest === digest
    ) {
      parent = binding.lineage.realm;
    }
  }
  const run = parent?.run ?? control.ids.uuid();
  return {
    launch: control.ids.uuid(),
    realm: { run, id: control.ids.uuid(), revision: 1 },
    parent,
    child: control.ids.uuid(),
    boot: control.boot,
  };
}

function advanceChild(
  control: LaunchControl,
  before: LauncherBinding,
  after: LauncherBinding,
): LauncherBinding {
  if (before.generation === after.generation || before.lineage === undefined) {
    return after;
  }
  return { ...after, lineage: { ...before.lineage, child: control.ids.uuid() } };
}

export {
  advanceChild,
  allowsPeer,
  isOwnerPeer,
  isScopedPeer,
  type LaunchControl,
  newLineage,
  type PeerSource,
  scopedPeerBinding,
  senderPeer,
};
