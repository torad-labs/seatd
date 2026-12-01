import { removeFileIfThereSync } from "../adapters/host-files/peer-files.adapter.ts";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { hostPidDomain, readProcStart } from "../composition/platform.ts";
import type { SessionRecordStore, UserSessionTitle } from "./acp.types.ts";
import { describeError, errorCode } from "./acp-error.policy.ts";
import { peerRecordFields } from "./acp-peer-record.policy.ts";

/*
 * The session record `seatd-pipe --acp` keeps at `<config>/sessions/<pid>.json` while it runs: what Claude Desktop,
 * seatd's daemon and any peer read to find this session, written again at each change of its status and withdrawn
 * when it ends. Its path comes from `acp-files.adapter.ts`.
 */

const ENTRYPOINT = "claude-desktop";
const BRIDGE_KIND = "seatd-pipe";

function removeRecordSafely(path: string | undefined): void {
  if (path === undefined) {
    return;
  }
  try {
    removeFileIfThereSync(path);
  } catch (error: unknown) {
    if (errorCode(error) !== "ENOENT") {
      process.stderr.write(`seatd-pipe: could not remove session record ${path}: ${describeError(error)}\n`);
    }
  }
}

interface SessionRecordOptions {
  readonly path: string | undefined;
  readonly cwd: string;
  readonly version: string;
  readonly hostSessionId: string | undefined;
  /** Whether the record names the socket this session serves, if it serves one (`acp-peer-record.policy.ts`). */
  readonly canNamePeerSocket: boolean;
  /** The startup name peers address this session by, written with the socket. */
  readonly sessionName?: string | undefined;
}

interface RecordStatus {
  readonly isBusy: boolean;
  readonly sessionId: string;
  readonly at: number;
}

function fieldsOf(
  options: SessionRecordOptions,
  current: {
    readonly now: number;
    readonly startedAt: number;
    readonly status: RecordStatus;
    readonly peer: Parameters<typeof peerRecordFields>[0];
    readonly userTitle: UserSessionTitle | undefined;
  },
): Record<string, string | number> {
  const { status, userTitle } = current;
  let reported = "idle";
  if (status.isBusy) {
    reported = "busy";
  }
  const record: Record<string, string | number> = {
    pid: process.pid,
    sessionId: status.sessionId,
    cwd: options.cwd,
    startedAt: current.startedAt,
    version: options.version,
    kind: "interactive",
    entrypoint: ENTRYPOINT,
    bridge: BRIDGE_KIND,
    status: reported,
    updatedAt: current.now,
    statusUpdatedAt: status.at,
    ...peerRecordFields(current.peer),
  };
  if (options.hostSessionId !== undefined && options.hostSessionId.length > 0) {
    record.hostSessionId = options.hostSessionId;
  }
  if (userTitle !== undefined) {
    record.name = userTitle.name;
    record.nameSince = userTitle.since;
    record.nameSource = "user";
  }
  return record;
}

function createSessionRecordStore(options: SessionRecordOptions): SessionRecordStore {
  let socketPath: string | undefined;
  const startedAt = Date.now();
  const procStartPromise = readProcStart(process.pid);
  const pidDomain = hostPidDomain();
  const { path } = options;
  let userTitle: UserSessionTitle | undefined;
  let current: RecordStatus | undefined;
  const persist = async (status: RecordStatus, now: number): Promise<void> => {
    if (path === undefined) {
      return;
    }
    const procStart = await procStartPromise;
    const peer = { socketPath, procStart, pidDomain, named: { name: options.sessionName, since: startedAt } };
    replacePrivateFileSync(
      path,
      JSON.stringify(fieldsOf(options, { now, startedAt, status, peer, userTitle })),
    );
  };
  return {
    setPeerSocket: (peerPath: string): void => {
      if (options.canNamePeerSocket) {
        socketPath = peerPath;
      }
    },
    rename: async (title: UserSessionTitle): Promise<void> => {
      userTitle = title;
      if (current !== undefined) {
        await persist(current, Date.now());
      }
    },
    write: async (input: Parameters<SessionRecordStore["write"]>[0]): Promise<void> => {
      const now = Date.now();
      userTitle ??= input.userTitle;
      current = { isBusy: input.isBusy, sessionId: input.sessionId, at: now };
      try {
        await persist(current, now);
      } catch (error: unknown) {
        // A status update must not interrupt a Desktop turn.
        process.stderr.write(`seatd-pipe: could not write session record ${path}: ${describeError(error)}\n`);
      }
    },
    remove: (): Promise<void> => {
      removeRecordSafely(path);
      return Promise.resolve();
    },
    // At once, so a forced exit can withdraw it too.
    removeSync: (): void => removeRecordSafely(path),
  };
}

export { createSessionRecordStore };
