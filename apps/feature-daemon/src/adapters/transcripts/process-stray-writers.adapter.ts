import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { type Placements, userPlacements } from "@seatd/host/session-membership";
import { MAX_PROCESSES } from "./observed-processes.ts";
import type { ProcessOwner, StrayWriters, WritableFile } from "./process-observation.types.ts";
import { ProcessReadUnavailableError } from "./process-reads.policy.ts";
import { isExpectedFsError } from "./transcript-files.ts";

/*
 * The writers a seat's own scan cannot reach on a host where a process can leave its seat (26-session-identity.md,
 * "Where a process can leave its seat"). There a seat's scan reads its leader's tree and terminal, and a process that
 * left both is still the seat's by the placement variable it carries. One pass over the user's processes finds every
 * one that carries a seat's placement outside the seat's members, and only those strays' descriptors are read here:
 * the seat's own scan read the rest. A process whose environment the host will not show (every Apple binary on macOS)
 * and that stands in no seat's tree or terminal is outside every seat by all the host can tell, as it is to the seat's
 * stop, and is not read.
 */

/** The work budget of one seat's strays, as of one seat's own writers scan: every descriptor read counts. */
const MAX_DESCRIPTORS = 4096;
/** The most of the user's processes one pass reads the placement of, as many as a scope's stop sweeps. */
const MAX_PASS_PROCESSES = 4096;
/** How long one pass over the user's placements answers a read that does not ask for a fresh one. */
const PASS_MS = 200;

interface Pass {
  readonly at: number;
  readonly placements: Placements;
}

interface Host {
  readonly facts: ProcessFacts;
  readonly membership: Pick<ContainmentMembership, "canLeave" | "members">;
}

/** The pids the pass found placed in the owner's scope and outside its members, or undefined when those are unknown. */
function straysOf(
  host: Host,
  request: { readonly owner: ProcessOwner & { readonly scope: string }; readonly placements: Placements },
): number[] | undefined {
  const { owner, placements } = request;
  const members = host.membership.members(
    { id: owner.scope, leader: owner.pid },
    { processes: MAX_PROCESSES },
  );
  if (members.kind !== "known") {
    return undefined;
  }
  const inside = new Set(members.value.pids);
  return [...placements]
    .filter(([pid, placed]) => placed.scope === owner.scope && !inside.has(pid))
    .map(([pid]) => pid);
}

/**
 * One stray's writable regular files, or undefined when it could not be read or changed. None when it has ended, at
 * any read of it: a process the host has no live one under the pid of holds nothing, whatever its table showed.
 */
function filesOfStray(
  facts: ProcessFacts,
  request: { readonly pid: number; readonly limit: number },
): { readonly files: WritableFile[]; readonly descriptors: number } | undefined {
  const { pid } = request;
  const before = facts.identity(pid);
  const table = facts.openFiles(pid, request.limit);
  const after = facts.identity(pid);
  if (before.kind === "absent" || table.kind === "absent" || after.kind === "absent") {
    return { files: [], descriptors: 0 };
  }
  if (
    before.kind !== "known" ||
    table.kind !== "known" ||
    after.kind !== "known" ||
    after.value.start !== before.value.start
  ) {
    return undefined;
  }
  const files = table.value.files
    .filter((file) => file.isWritable)
    .map((file) => ({ path: file.path, device: file.device, inode: file.inode, pids: [pid] }));
  return { files, descriptors: table.value.descriptors };
}

/** Every writable regular file the strays hold, or undefined when any of them could not be read or changed. */
function filesOfStrays(
  facts: ProcessFacts,
  strays: readonly number[] | undefined,
): WritableFile[] | undefined {
  if (strays === undefined) {
    return undefined;
  }
  const files: WritableFile[] = [];
  let descriptors = 0;
  for (const pid of strays) {
    const held = filesOfStray(facts, { pid, limit: MAX_DESCRIPTORS - descriptors });
    if (held === undefined) {
      return undefined;
    }
    descriptors += held.descriptors;
    files.push(...held.files);
  }
  return files;
}

/** The owners with their scopes, or undefined when one has none: a seat with no scope has no placement to find. */
function scopedOf(
  owners: readonly ProcessOwner[],
): (ProcessOwner & { readonly scope: string })[] | undefined {
  const scoped: (ProcessOwner & { readonly scope: string })[] = [];
  for (const owner of owners) {
    const { scope } = owner;
    if (scope === undefined) {
      return undefined;
    }
    scoped.push({ ...owner, scope });
  }
  return scoped;
}

function collectStrayWriters(
  host: Host,
  scoped: readonly (ProcessOwner & { readonly scope: string })[],
  placements: Placements | undefined,
): StrayWriters {
  if (placements === undefined) {
    return { kind: "unknown" };
  }
  const files: WritableFile[] = [];
  for (const owner of scoped) {
    const held = filesOfStrays(host.facts, straysOf(host, { owner, placements }));
    if (held === undefined) {
      return { kind: "unknown" };
    }
    files.push(...held);
  }
  return { kind: "complete", files };
}

/**
 * The writable regular files of every process that carries one of the owners' placement outside that owner's members.
 * Where the host keeps the grouping (`canLeave` false) a seat's scope already holds every process placed in it, so its
 * own scan is whole and nothing strays. Unknown when an owner has no scope (on any host: such a seat's scan is a tree
 * everywhere), its members or the pass over the user's processes cannot be read, or a stray's descriptors cannot be.
 */
export function createStrayWriters(
  host: Host,
): (owners: readonly ProcessOwner[], options?: { readonly isFresh?: boolean }) => StrayWriters {
  let pass: Pass | undefined;
  const placementsOf = (isFresh: boolean): Placements | undefined => {
    if (!isFresh && pass !== undefined && Date.now() - pass.at < PASS_MS) {
      return pass.placements;
    }
    const read = userPlacements(host.facts, { processes: MAX_PASS_PROCESSES });
    if (read.kind !== "known") {
      return undefined;
    }
    pass = { at: Date.now(), placements: read.value };
    return read.value;
  };
  return (owners: readonly ProcessOwner[], options: { readonly isFresh?: boolean } = {}): StrayWriters => {
    // Wherever it runs, a seat with no scope has a tree scan and no placement to find its strays by.
    const scoped = scopedOf(owners);
    if (scoped === undefined) {
      return { kind: "unknown" };
    }
    if (!host.membership.canLeave) {
      return { kind: "complete", files: [] };
    }
    try {
      return collectStrayWriters(host, scoped, placementsOf(options.isFresh === true));
    } catch (error) {
      if (error instanceof ProcessReadUnavailableError || isExpectedFsError(error)) {
        return { kind: "unknown" };
      }
      throw error;
    }
  };
}
