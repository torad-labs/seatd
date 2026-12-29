import { lstatSync, readdirSync } from "node:fs";
import { isRecordedStart, type StartForm } from "@seatd/host/process-start";
import { readBoundedJsonRecord } from "#adapters/host-files/bounded-record.ts";
import type { SeatObservedProcess } from "#features/seats/seat-process-inspection.port.ts";
import { isJsonRecord } from "#kernel/json-shape.ts";
import { peerRouteOf } from "./peer-route.policy.ts";
import type { ProcessObserver, ProcessOwner } from "./process-observation.types.ts";
import { isExpectedFsError } from "./transcript-files.ts";

const MAX_RECORD_BYTES = 32_768;
const MAX_KEY_BYTES = 4096;
const OWNER_PERMISSIONS = 0o100;
const MAX_TOKEN_LENGTH = 256;
const RECORD_NAME = /^[1-9]\d*\.json$/u;

interface PeerLookup {
  readonly recordsDir: string;
  readonly sessionId?: string | undefined;
  readonly owner: ProcessOwner;
  /**
   * The pid space this daemon lives in, as Claude Code writes it in its records (HostFacts' `pidDomain`). A record of
   * another space names pids this daemon cannot see; undefined, where the host does not say, matches no record.
   */
  readonly pidDomain: string | undefined;
  /** The forms Claude Code writes its start in, from its profile's transcripts; absent, the host's start itself. */
  readonly procStartForms?: readonly StartForm[] | undefined;
}

interface PeerRecord {
  readonly pid: number;
  readonly sessionId: string;
  readonly procStart: string;
  readonly messagingSocketPath: string;
  readonly peerProtocol: number;
  readonly version: string;
  /**
   * Whether the socket is how the daemon reaches this session (`peerRouteOf`). The `seatd-pipe` bridge's registration
   * names its socket for other senders and is never one: it still counts as a claim on the socket it names.
   */
  readonly isSocketRoute: boolean;
}

interface PeerTarget {
  readonly socketPath: string;
  readonly sessionId: string;
  readonly token: string | undefined;
  isCurrent(): boolean;
}

function recordOf(path: string, pidDomain: string | undefined): PeerRecord | undefined {
  const row = readBoundedJsonRecord(path, MAX_RECORD_BYTES, { isExpectedFsError });
  if (pidDomain === undefined || row?.pidDomain !== pidDomain || !path.endsWith(`/${row.pid}.json`)) {
    return undefined;
  }
  if (
    row === undefined ||
    !Number.isSafeInteger(row.pid) ||
    typeof row.pid !== "number" ||
    typeof row.sessionId !== "string" ||
    typeof row.procStart !== "string" ||
    typeof row.messagingSocketPath !== "string" ||
    typeof row.version !== "string" ||
    row.peerProtocol !== 1
  ) {
    return undefined;
  }
  return {
    pid: row.pid,
    sessionId: row.sessionId,
    procStart: row.procStart,
    messagingSocketPath: row.messagingSocketPath,
    peerProtocol: row.peerProtocol,
    version: row.version,
    isSocketRoute: peerRouteOf(row) === "socket",
  };
}

class InvalidPeerKeyError extends Error {}

function tokenOf(lookup: PeerLookup, record: PeerRecord): string | undefined {
  const hash = new Bun.CryptoHasher("sha256").update(record.messagingSocketPath).digest("hex");
  const path = `${lookup.recordsDir}/${record.pid}.${hash}.key`;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode % OWNER_PERMISSIONS !== 0) {
      throw new InvalidPeerKeyError("native peer key is not private");
    }
    const key = readBoundedJsonRecord(path, MAX_KEY_BYTES, { isExpectedFsError });
    const token = key?.peerToken;
    if (typeof token === "string" && token.length > 0 && token.length <= MAX_TOKEN_LENGTH) {
      return token;
    }
    throw new InvalidPeerKeyError("native peer key is malformed");
  } catch (error) {
    if (isJsonRecord(error) && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

/** Whether a registration names this observed process: its pid, and its start in a form Claude Code writes it in. */
function isRecordOf(
  record: Pick<PeerRecord, "pid" | "procStart">,
  seen: {
    readonly process: SeatObservedProcess;
    readonly lookup: PeerLookup;
    readonly observer: ProcessObserver;
  },
): boolean {
  const { process, lookup, observer } = seen;
  return (
    process.pid === record.pid &&
    isRecordedStart(record.procStart, {
      start: process.identity,
      forms: lookup.procStartForms,
      startAs: observer.startAs,
    })
  );
}

/** Join the exact inspected session to one registration in the seat's own process scope/tree. */
function findClaudePeer(lookup: PeerLookup, observer: ProcessObserver): PeerTarget | undefined {
  try {
    const observation = observer.observe(lookup.owner, { isFresh: true });
    if (observation.kind !== "known") {
      return undefined;
    }
    const records = readdirSync(lookup.recordsDir)
      .filter((name) => RECORD_NAME.test(name))
      .map((name) => ({
        path: `${lookup.recordsDir}/${name}`,
        row: recordOf(`${lookup.recordsDir}/${name}`, lookup.pidDomain),
      }));
    const matches = records.filter((entry) => {
      const candidate = entry.row;
      return (
        candidate?.isSocketRoute === true &&
        (lookup.sessionId === undefined || candidate.sessionId === lookup.sessionId) &&
        observation.processes.some((process) => isRecordOf(candidate, { process, lookup, observer }))
      );
    });
    const [match] = matches;
    const row = match?.row;
    if (matches.length !== 1 || match === undefined || row === undefined || row.version.trim().length === 0) {
      return undefined;
    }
    if (
      records.some(
        (entry) => entry.path !== match.path && entry.row?.messagingSocketPath === row.messagingSocketPath,
      )
    ) {
      return undefined;
    }
    return {
      socketPath: row.messagingSocketPath,
      sessionId: row.sessionId,
      token: tokenOf(lookup, row),
      isCurrent: (): boolean => {
        // Thread membership may change while the same process keeps this registration.
        // Re-join a fresh authoritative scope/tree below instead of freezing its old task list.
        if (!Bun.deepEquals(row, recordOf(match.path, lookup.pidDomain))) {
          return false;
        }
        const current = findClaudePeer(lookup, observer);
        return current?.socketPath === row.messagingSocketPath && current.sessionId === row.sessionId;
      },
    };
  } catch (error) {
    if (isExpectedFsError(error) || error instanceof InvalidPeerKeyError) {
      return undefined;
    }
    throw error;
  }
}

export type { PeerLookup, PeerTarget };
export { findClaudePeer, isRecordOf, MAX_RECORD_BYTES, RECORD_NAME };
