import type { LeaseRefused } from "../socket-lease.port.ts";

/*
 * What a lease learns from its socket path once it holds the lease, written once for every platform that binds a
 * path (.dev/plans/macos-support, milestone 05): whether the path fits the host, whether anyone answers there, what
 * sits there, and the removal of a stale socket this user owns. The lease holds the election; this file holds the
 * path. It needs only Bun's connect and file.
 */

/** How long the liveness probe waits before a silent path counts as live (`server/SocketServer.kt:611`). */
const PROBE_TIMEOUT_MS = 2000;

function readErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code: unknown = error.code;
    if (typeof code === "string") {
      return code;
    }
  }
  return undefined;
}

function readMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** Connect errors that prove no listener answered at the path, rather than a local failure such as EMFILE. */
const PROBE_REFUSED_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ECONNREFUSED",
  "ECONNRESET",
  "EACCES",
  "EPERM",
  "ENOTDIR",
  "ENOTSOCK",
  "EINVAL",
  "EPROTOTYPE",
  "ELOOP",
  "ENAMETOOLONG",
]);

function isProbeRefused(error: unknown): boolean {
  const code = readErrorCode(error);
  return code !== undefined && PROBE_REFUSED_CODES.has(code);
}

/**
 * This process's effective uid, or undefined where the runtime has none. An unknown self cannot
 * prove ownership, so the path fails closed as foreign (`server/SocketServer.kt:749-753`).
 */
function readSelfUid(): number | undefined {
  const uid = process.geteuid?.();
  if (typeof uid === "number") {
    return uid;
  }
  return undefined;
}

/**
 * Asks whether anyone answers at the path. Resolves true on a connect and on silence past the
 * deadline (a hung peer still holds the path), false on a refused connect. The boolean alone
 * crosses into classification: under Bun a genuinely stale socket also reports connect-`ENOENT`,
 * so the error must never stand in for the stat (`server/SocketServer.kt:738-740`).
 */
function probeSocketLiveness(socketPath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    let isSettled = false;
    let probe: { terminate(): void } | undefined;
    const settle = (isLive: boolean): void => {
      if (isSettled) {
        return;
      }
      isSettled = true;
      clearTimeout(deadline);
      probe?.terminate();
      resolve(isLive);
    };
    const fail = (error: unknown): void => {
      if (isSettled) {
        return;
      }
      if (isProbeRefused(error)) {
        settle(false);
        return;
      }
      isSettled = true;
      clearTimeout(deadline);
      probe?.terminate();
      reject(error);
    };
    const deadline = setTimeout(() => settle(true), PROBE_TIMEOUT_MS);
    deadline.unref();
    void Bun.connect({
      unix: socketPath,
      socket: {
        open: () => settle(true),
        data: () => undefined,
        drain: () => undefined,
        close: () => undefined,
        error: () => undefined,
        connectError: (_socket: unknown, error: Error) => fail(error),
      },
    }).then(
      (peer) => {
        if (isSettled) {
          peer.terminate();
          return;
        }
        probe = peer;
        settle(true);
      },
      (error: unknown) => fail(error),
    );
  });
}

/**
 * What sits at the socket path, decided by stat alone except for the owned-socket row, which the
 * probe answers (`server/SocketServer.kt:723-755`).
 */
type PathDisposition = "absent" | "staleOwned" | "livePeer" | "foreignOwner" | "notASocket" | "unreadable";

async function classifySocketPath(options: {
  readonly socketPath: string;
  readonly isLive: boolean;
}): Promise<PathDisposition> {
  let stats: { isSocket(): boolean; uid: number };
  try {
    stats = await Bun.file(options.socketPath).stat();
  } catch (error) {
    if (readErrorCode(error) === "ENOENT") {
      return "absent";
    }
    return "unreadable";
  }
  if (stats.isSocket() !== true) {
    return "notASocket";
  }
  const self = readSelfUid();
  if (self === undefined || stats.uid !== self) {
    return "foreignOwner";
  }
  if (options.isLive) {
    return "livePeer";
  }
  return "staleOwned";
}

type RefusedDisposition = Exclude<PathDisposition, "absent" | "staleOwned">;

/** What sits at a path that no lease could have put there: a program that is not seatd, another user's, or no socket. */
const NEVER_SEATDS: ReadonlySet<PathDisposition> = new Set(["livePeer", "foreignOwner", "notASocket"]);

/** What the lease says when the path holds something that is never removed. */
function refusalDetail(disposition: RefusedDisposition, socketPath: string): string {
  switch (disposition) {
    case "livePeer": {
      // The lease is held here, so whatever answers took no seatd lease for this path: it is another program.
      return `a live program that is not seatd answers at ${socketPath}, without seatd's lease for it; nothing was removed`;
    }
    case "foreignOwner": {
      return `the socket at ${socketPath} belongs to another user; nothing was removed`;
    }
    case "notASocket": {
      return `the path ${socketPath} exists but is not a socket; nothing was removed`;
    }
    case "unreadable": {
      return `the path ${socketPath} cannot be read; nothing was removed`;
    }
    default: {
      const unreachable: never = disposition;
      throw new Error(`no refusal is worded for ${String(unreachable)}`);
    }
  }
}

/**
 * What the path calls for once the lease is held: the refusal, or undefined when the listener
 * may bind. A stale socket this user owns is removed here, and only here.
 */
async function clearPath(
  disposition: PathDisposition,
  socketPath: string,
): Promise<LeaseRefused | undefined> {
  if (disposition === "absent") {
    return undefined;
  }
  if (disposition !== "staleOwned") {
    return { reason: disposition, detail: refusalDetail(disposition, socketPath) };
  }
  // The only unlink a lease makes, and it runs only for the lease winner, only on a
  // socket, only on one this user owns, and only on one that answers nobody.
  try {
    await Bun.file(socketPath).delete();
  } catch (error) {
    if (readErrorCode(error) !== "ENOENT") {
      // A directory this user cannot write holds the file: the refusal is the same as for
      // any path that cannot be handled, and the caller stops on it with its reason logged.
      return {
        reason: "unreadable",
        detail: `the stale socket at ${socketPath} cannot be removed: ${readMessage(error)}; nothing was removed`,
      };
    }
  }
  return undefined;
}

/**
 * The refusal of a path longer than the host binds, or undefined when it fits. Bun binds a longer one through its
 * folder when its base name is short, and only another Bun can then reach it (milestone 05's status), so the lease
 * refuses it before anything is held or bound.
 */
export function socketPathRefusal(socketPath: string, limitBytes: number): LeaseRefused | undefined {
  const bytes = new TextEncoder().encode(socketPath).byteLength;
  if (bytes <= limitBytes) {
    return undefined;
  }
  return {
    reason: "tooLong",
    detail: `the socket path ${socketPath} is ${bytes} bytes, longer than the ${limitBytes} this host binds; nothing was bound`,
  };
}

/**
 * The refusal of a path that holds something no seatd put there, found without the lease and without changing
 * anything, or undefined when the path is clear, stale or unreadable and only the lease can decide. A lease whose
 * mark is not there yet asks this first, so a root another program uses is refused before the lease writes into it.
 */
export async function foreignPathRefusal(socketPath: string): Promise<LeaseRefused | undefined> {
  const isLive = await probeSocketLiveness(socketPath);
  const disposition = await classifySocketPath({ socketPath, isLive });
  if (disposition === "absent" || disposition === "staleOwned" || !NEVER_SEATDS.has(disposition)) {
    return undefined;
  }
  return { reason: disposition, detail: refusalDetail(disposition, socketPath) };
}

/**
 * Probes the path, classifies it, and clears it of a stale socket this user owns. Resolves to the
 * refusal the path calls for, or undefined when the listener may bind.
 */
export async function settleSocketPath(socketPath: string): Promise<LeaseRefused | undefined> {
  const isLive = await probeSocketLiveness(socketPath);
  const disposition = await classifySocketPath({ socketPath, isLive });
  return await clearPath(disposition, socketPath);
}
