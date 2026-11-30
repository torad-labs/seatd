import { removeFileIfThereSync } from "../adapters/host-files/peer-files.adapter.ts";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { hostPidDomain, readProcStart } from "../composition/platform.ts";
import type { SessionRecordStore } from "./acp.types.ts";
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

function createSessionRecordStore(options: {
  readonly path: string | undefined;
  readonly cwd: string;
  readonly version: string;
  readonly hostSessionId: string | undefined;
  /** Whether the record names the socket this session serves, if it serves one (`acp-peer-record.policy.ts`). */
  readonly canNamePeerSocket: boolean;
  /** The name peers address this session by (`CLAUDE_CODE_SESSION_NAME`), written with the socket. */
  readonly sessionName?: string | undefined;
}): SessionRecordStore {
  let socketPath: string | undefined;
  const startedAt = Date.now();
  const procStartPromise = readProcStart(process.pid);
  const pidDomain = hostPidDomain();
  return {
    setPeerSocket: (path: string): void => {
      if (options.canNamePeerSocket) {
        socketPath = path;
      }
    },
    write: async (input: { readonly isBusy: boolean; readonly sessionId: string }): Promise<void> => {
      if (options.path === undefined) {
        return;
      }
      const now = Date.now();
      const procStart = await procStartPromise;
      let status = "idle";
      if (input.isBusy) {
        status = "busy";
      }
      const record: Record<string, string | number> = {
        pid: process.pid,
        sessionId: input.sessionId,
        cwd: options.cwd,
        startedAt,
        version: options.version,
        kind: "interactive",
        entrypoint: ENTRYPOINT,
        bridge: BRIDGE_KIND,
        status,
        updatedAt: now,
        statusUpdatedAt: now,
        ...peerRecordFields({
          socketPath,
          procStart,
          pidDomain,
          named: { name: options.sessionName, since: startedAt },
        }),
      };
      if (options.hostSessionId !== undefined && options.hostSessionId.length > 0) {
        record.hostSessionId = options.hostSessionId;
      }
      try {
        replacePrivateFileSync(options.path, JSON.stringify(record));
      } catch (error: unknown) {
        // Log but keep Desktop turns uninterrupted when the session record cannot be written.
        process.stderr.write(
          `seatd-pipe: could not write session record ${options.path}: ${describeError(error)}\n`,
        );
      }
    },
    remove: (): Promise<void> => {
      removeRecordSafely(options.path);
      return Promise.resolve();
    },
    // At once, so a forced exit can withdraw it too.
    removeSync: (): void => removeRecordSafely(options.path),
  };
}

export { createSessionRecordStore };
