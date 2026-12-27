import type { VerbsInFlight } from "#features/daemon/daemon.types.ts";
import type { DaemonServer, ListenFailure } from "#features/daemon/daemon-server.port.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { Result } from "#kernel/result.ts";

/**
 * The server as the daemon holds it, with the background blocks' work (the messaging pump's cycle, the turn inbox's
 * entry passes, the drained seats' resumes) counted among what the daemon waits for. The server's own wait covers
 * verbs; the blocks are not verbs. The quiesce waits for both, and so does the close a shutdown signal ends in, before
 * the lease is released: without it a cycle could still be pasting into a seat while the next daemon takes over.
 */
export function serverAwaitingBlocks(
  server: DaemonServer,
  blocks: {
    settled(): Promise<void>;
    stopInbox?(): Promise<void>;
    readonly logger?: Logger | undefined;
  },
): DaemonServer {
  let stopping: Promise<void> | undefined;
  return {
    listen: (socketPath: AbsolutePath): Promise<Result<void, ListenFailure>> => server.listen(socketPath),
    startPrograms: (): void => server.startPrograms?.(),
    refuseVerbs: (): void => server.refuseVerbs(),
    inFlightSettled: async (): Promise<void> => {
      await Promise.all([server.inFlightSettled(), blocks.settled()]);
    },
    verbsInFlight: (): VerbsInFlight => server.verbsInFlight(),
    closeAdmission: (): void => {
      if (stopping === undefined) {
        stopping = blocks.stopInbox?.();
        void stopping?.catch((error: unknown) => {
          blocks.logger?.error("stopping inbox during admission close failed", { error });
        });
      }
      server.closeAdmission();
    },
    close: async (): Promise<void> => {
      await Promise.all([blocks.settled(), stopping]);
      await server.close();
    },
  };
}
