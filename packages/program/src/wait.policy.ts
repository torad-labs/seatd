import { compareKey } from "./field-schema.policy.ts";
import type { CheckObjective, EvidencePort, ExtensionPort } from "./program-data.types.ts";
import { type Pools, poolDemand } from "./provider-contract.policy.ts";
import { named } from "./requirements.policy.ts";

type Canonicalize = (absolute: string) => string;
interface Locks {
  readonly resources: Set<string>;
  readonly workspaces: Set<string>;
  readonly pools: Pools;
}

function normalize(path: string): string {
  if (!path.startsWith("/") || path.includes("\0")) {
    throw new Error("Expected absolute workspace path");
  }
  const parts: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "..") {
      parts.pop();
    } else if (segment !== "" && segment !== ".") {
      parts.push(segment);
    }
  }
  return `/${parts.join("/")}`;
}

function workspace(path: string, canonicalize: Canonicalize): string {
  return normalize(canonicalize(normalize(path)));
}

function sharedWorkspaces(goal: CheckObjective, canonicalize: Canonicalize): Set<string> {
  const workspaces = new Set<string>();
  const single = goal.endpoint?.template;
  if (single?.workspace === "shared") {
    workspaces.add(workspace(single.cwd, canonicalize));
  }
  for (const cap of goal.caps ?? []) {
    if (cap.mode === "exclusive" && cap.kind !== "service" && cap.endpoint.template.workspace === "shared") {
      workspaces.add(workspace(cap.endpoint.template.cwd, canonicalize));
    }
  }
  return workspaces;
}

function exclusive(goal: CheckObjective, isHolding: boolean, canonicalize: Canonicalize): Locks {
  const resources = new Set<string>();
  for (const resource of goal.resources ?? []) {
    if (!(named(resource.id) && Number.isSafeInteger(resource.capacity) && resource.capacity >= 1)) {
      throw new Error("Invalid resource capacity");
    }
    if (resource.capacity === 1 && (!isHolding || resource.held)) {
      resources.add(resource.id);
    }
  }
  const workspaces = sharedWorkspaces(goal, canonicalize);
  return { resources, workspaces, pools: poolDemand(goal.caps ?? []) };
}

function contains(parent: string, child: string): boolean {
  return parent === "/" || parent === child || child.startsWith(`${parent}/`);
}
function conflict(held: Locks, needed: Locks): string | undefined {
  const conflicts = [...needed.resources].filter((id) => held.resources.has(id));
  for (const [id, pool] of needed.pools) {
    const occupied = held.pools.get(id);
    if (occupied && occupied.clients + pool.clients > occupied.capacity) {
      conflicts.push(`service:${id}`);
    }
  }
  for (const a of held.workspaces) {
    for (const b of needed.workspaces) {
      if (contains(a, b) || contains(b, a)) {
        conflicts.push(`workspace:${a}`);
      }
    }
  }
  return conflicts.toSorted(compareKey).at(0);
}

function shortest(paths: readonly string[][]): string[] | undefined {
  return paths
    .toSorted((a, b) => {
      if (a.length !== b.length) {
        return a.length - b.length;
      }
      const left = a.join("\0");
      const right = b.join("\0");
      if (left === right) {
        return 0;
      }
      if (left < right) {
        return -1;
      }
      return 1;
    })
    .at(0);
}

/** Evaluate an OR inside its own parent's dependency graph, not against a global set of names. */
function unresolved(goal: CheckObjective, blocked: ReadonlyMap<string, string[]>): string[][] {
  const waits = goal.requires ?? [];
  const done = new Set<string>();
  for (let size = -1; size !== done.size; ) {
    ({ size } = done);
    for (const wait of waits) {
      if (
        wait.after.every((id) => done.has(id)) &&
        (!blocked.has(wait.id) || wait.anyOf?.some((id) => done.has(id)))
      ) {
        done.add(wait.id);
      }
    }
  }
  return blockedWaits(waits, done, blocked);
}

function includeDependencies(
  ids: Set<string>,
  byId: ReadonlyMap<string, EvidencePort>,
  done?: ReadonlySet<string>,
): void {
  for (const id of ids) {
    const wait = byId.get(id);
    if (wait !== undefined && done?.has(id) !== true) {
      for (const predecessor of wait.after) {
        ids.add(predecessor);
      }
      for (const alternate of wait.anyOf ?? []) {
        ids.add(alternate);
      }
    }
  }
}
function blockedWaits(
  waits: readonly EvidencePort[],
  done: ReadonlySet<string>,
  blocked: ReadonlyMap<string, string[]>,
): string[][] {
  // A port outside requires is a dynamic join. It has no pre-start alternative.
  const referenced = new Set(waits.flatMap((wait) => [...wait.after, ...(wait.anyOf ?? [])]));
  const required = new Set(waits.filter((wait) => !referenced.has(wait.id)).map((wait) => wait.id));
  const byId = new Map(waits.map((wait) => [wait.id, wait]));
  // A closed component without a root cannot discharge its own blocked waits.
  const connected = new Set(required);
  includeDependencies(connected, byId);
  for (const wait of waits) {
    if (!connected.has(wait.id)) {
      required.add(wait.id);
    }
  }
  includeDependencies(required, byId, done);
  return [...blocked]
    .filter(([id]) => !done.has(id) && (!byId.has(id) || required.has(id)))
    .map(([, path]) => path);
}

interface Search {
  readonly held: Locks;
  readonly canonicalize: Canonicalize;
}
function childLocks(goal: CheckObjective, port: ExtensionPort, search: Search): Locks {
  const { child, id } = port;
  const needed = exclusive(child, false, search.canonicalize);
  // A legacy pre-start single is run under its single parent's exact lease.
  // Dynamic joins and separately owned cluster members must acquire their own.
  if (
    !(goal.contract || child.contract) &&
    goal.endpoint?.template.workspace === "shared" &&
    child.endpoint?.template.workspace === "shared" &&
    goal.requires?.some((wait) => wait.id === id)
  ) {
    const current = workspace(goal.endpoint.template.cwd, search.canonicalize);
    if (workspace(child.endpoint.template.cwd, search.canonicalize) === current) {
      needed.workspaces.delete(current);
    }
  }
  return needed;
}
function occupiedPools(search: Search, needed: Locks): Pools {
  const pools = new Map(search.held.pools);
  for (const [provider, pool] of needed.pools) {
    const current = pools.get(provider);
    if (current !== undefined) {
      pools.set(provider, { ...current, clients: current.clients + pool.clients });
    }
  }
  return pools;
}
function blockedPaths(goal: CheckObjective, ports: readonly ExtensionPort[], search: Search): string[][] {
  const blocked = new Map<string, string[]>();
  for (const port of ports) {
    const { child, id } = port;
    const needed = childLocks(goal, port, search);
    const lock = conflict(search.held, needed);
    if (lock !== undefined) {
      blocked.set(id, [id, lock]);
    } else if (child.extension) {
      const pools = occupiedPools(search, needed);
      const nested = shortest(
        blockedPaths(child, child.extension.ports, { ...search, held: { ...search.held, pools } }),
      );
      if (nested) {
        blocked.set(id, [id, ...nested]);
      }
    }
  }
  return unresolved(goal, blocked);
}

function identity(path: string): string {
  return path;
}
function witness(
  parent: CheckObjective,
  ports: readonly ExtensionPort[],
  canonicalize: Canonicalize,
): string[] | undefined {
  const held = exclusive(parent, true, canonicalize);
  if (held.resources.size === 0 && held.workspaces.size === 0 && held.pools.size === 0) {
    return;
  }
  const path = shortest(blockedPaths(parent, ports, { held, canonicalize }));
  if (path) {
    return [parent.action, ...path, parent.action];
  }
}

function reject(path: readonly string[] | undefined): void {
  if (path) {
    throw new Error(
      `WAIT_CYCLE: ${path.join(" → ")}; release the exclusive resource before attaching or use an independent workspace`,
    );
  }
}
/** Admission supplies its filesystem's alias resolution. Verification and replay stay entirely data-only. */
function checkWorkspaceWaits(goal: CheckObjective, canonicalize: Canonicalize = identity): void {
  const cache = new Map<string, string>();
  function resolve(path: string): string {
    const prior = cache.get(path);
    if (prior !== undefined) {
      return prior;
    }
    const canonical = canonicalize(path);
    cache.set(path, canonical);
    return canonical;
  }
  const queue = [goal];
  const paths: string[][] = [];
  for (const parent of queue) {
    if (parent.extension) {
      const path = witness(parent, parent.extension.ports, resolve);
      if (path) {
        paths.push(path);
      }
      for (const port of parent.extension.ports) {
        queue.push(port.child);
      }
    }
  }
  reject(shortest(paths));
}

export { checkWorkspaceWaits };
