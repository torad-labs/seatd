import { samePeer, type TerminalPeer, terminalPeer } from "./terminal-peer.adapter.ts";

const MAX_FDS = 4096;
const BUDGET_MS = 100;
const FD_NUMBER = /^[0-9]+$/u;
const TTY_INDEX = /^tty-index:\s*(?<value>\d+)$/mu;
const MOUNT = /^mnt_id:\s*(?<value>\d+)$/mu;
const MAX_FD_INFO = 1024;
const MAX_MASTER_ALIASES = 8;
const EXPECTED_PROCFS_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
  "EBADF",
  "ESRCH",
]);

function describeError(error: unknown): string {
  if (error instanceof Error) {
    if ("code" in error && typeof error.code === "string") {
      return `${error.code}: ${error.message}`;
    }
    return error.message;
  }
  return String(error);
}

function isExpectedProcfsError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return EXPECTED_PROCFS_CODES.has(error.code);
  }
  return false;
}

async function fdInfo(name: string): Promise<string> {
  try {
    return await Bun.file(`/proc/self/fdinfo/${name}`).slice(0, MAX_FD_INFO).text();
  } catch (failure) {
    if (failure instanceof Error && "code" in failure && failure.code === "ENOENT") {
      return "";
    }
    throw failure;
  }
}

interface Master {
  readonly fd: number;
  readonly key: string;
}

export interface TerminalAllocation {
  readonly masters: readonly number[];
  readonly peer: TerminalPeer;
}

export type BoundedAllocation<T> =
  | { readonly kind: "ok"; readonly value: T | undefined }
  | { readonly kind: "timeout" }
  | { readonly kind: "error"; readonly reason: string };

/** Bound allocation bookkeeping without changing a successfully launched program's lifetime. */
export function withinAllocation<T>(work: Promise<T | undefined>): Promise<BoundedAllocation<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<BoundedAllocation<T>>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "timeout" }), BUDGET_MS);
  });
  const settled = work.then(
    (value: T | undefined): BoundedAllocation<T> => ({ kind: "ok", value }),
    (error: unknown): BoundedAllocation<T> => ({ kind: "error", reason: describeError(error) }),
  );
  return Promise.race([settled, deadline]).finally(() => clearTimeout(timer));
}

/** Only allocation scans descriptors. Status probes use the retained masters directly. */
export async function terminalMasters(): Promise<readonly Master[] | undefined> {
  const started = performance.now();
  const masters: Master[] = [];
  let count = 0;
  try {
    for await (const name of new Bun.Glob("*").scan("/proc/self/fdinfo")) {
      if (!FD_NUMBER.test(name)) {
        return undefined;
      }
      count += 1;
      if (count > MAX_FDS || performance.now() - started > BUDGET_MS) {
        return undefined;
      }
      const text = await fdInfo(name);
      const index = TTY_INDEX.exec(text)?.groups?.value;
      const mount = MOUNT.exec(text)?.groups?.value;
      if (index !== undefined && mount !== undefined) {
        masters.push({ fd: Number(name), key: `${name}:${index}:${mount}` });
      }
    }
    return masters;
  } catch (error: unknown) {
    if (isExpectedProcfsError(error)) {
      return undefined;
    }
    throw error;
  }
}

export async function terminalAllocation(
  before: readonly Master[] | undefined,
): Promise<TerminalAllocation | undefined> {
  if (before === undefined) {
    return undefined;
  }
  const after = await terminalMasters();
  const previous = new Set(before.map((master: Master) => master.key));
  const added = after?.filter((master: Master) => !previous.has(master.key));
  if (added === undefined || added.length === 0 || added.length > MAX_MASTER_ALIASES) {
    return undefined;
  }
  const peers = await Promise.all(added.map((master: Master) => terminalPeer(master.fd)));
  const [peer] = peers;
  if (
    peer === undefined ||
    peers.some((candidate) => candidate === undefined || !samePeer(candidate, peer))
  ) {
    return undefined;
  }
  return { masters: added.map((master: Master) => master.fd), peer };
}

export async function allocationIsCurrent(allocation: TerminalAllocation): Promise<boolean> {
  const peers = await Promise.all(allocation.masters.map(terminalPeer));
  return peers.every((peer) => peer !== undefined && samePeer(peer, allocation.peer));
}
