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
}

interface PeerSource {
  readonly connector?: SocketPeer;
  inspect?(): SocketPeer;
}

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
function originOf(control: LaunchControl, peer: ProcessIdentity): Origin {
  const walked: ProcessIdentity[] = [];
  let current = peer;
  let result: Origin = "unresolved";
  while (walked.length < MAX_PARENTS) {
    const { pid, start } = current;
    walked.push(current);
    const found = recorded(control, current);
    // A planned child can open the daemon socket before its launcher's start report arrives.
    if (
      walked.length > 1 &&
      control.bindings
        .forPid(current.pid)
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

export { advanceChild, isOwnerPeer, type LaunchControl, newLineage, senderPeer };
