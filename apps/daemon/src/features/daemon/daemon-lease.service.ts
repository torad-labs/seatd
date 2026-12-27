import type { HeldLease, SocketLease } from "@seatd/host/socket-lease.port";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { DaemonCore } from "./daemon-core.types.ts";
import type { DaemonServer } from "./daemon-server.port.ts";

interface Holding {
  lease: HeldLease | undefined;
}

interface LeaseContext {
  readonly deps: DaemonLeaseDeps;
  readonly core: DaemonCore;
  readonly holding: Holding;
}

async function releaseLease(holding: Holding): Promise<void> {
  await using _leaseToRelease = holding.lease;
  holding.lease = undefined;
}

async function takeLeaseAndListen(context: LeaseContext): Promise<void> {
  const { deps, core, holding } = context;
  const { socketPath } = deps.config;
  const acquired = await deps.lease.acquire(socketPath);
  if (!acquired.ok) {
    deps.logger.error("socket lease refused", {
      reason: acquired.error.reason,
      detail: acquired.error.detail,
    });
    core.dispatch({ kind: "leaseRefused", reason: `${acquired.error.reason}: ${acquired.error.detail}` });
    return;
  }
  if (core.state().kind !== "leased") {
    await acquired.value[Symbol.asyncDispose]();
    return;
  }
  const listened = await deps.server.listen(socketPath);
  if (!listened.ok) {
    await acquired.value[Symbol.asyncDispose]();
    deps.logger.error("socket bind failed", { reason: listened.error.reason });
    core.dispatch({ kind: "leaseRefused", reason: `bind failed: ${listened.error.reason}` });
    return;
  }
  holding.lease = acquired.value;
  if (core.state().kind !== "leased") {
    await deps.server.close();
    await releaseLease(holding);
    return;
  }
  core.dispatch({ kind: "listening" });
}

export interface DaemonLeaseDeps {
  readonly lease: SocketLease;
  readonly server: DaemonServer;
  readonly logger: Logger;
  readonly config: { readonly socketPath: AbsolutePath };
}

/** The socket lease the daemon holds from the moment it takes it until it gives it back. */
export interface DaemonLease {
  /**
   * One effect, because the stale-socket unlink must never run without the lease. A bind that fails
   * after the lease was taken gives the lease back before reporting, so no later start is refused by
   * this one (`server/SocketServer.kt:1810-1833`). A start the machine has left since gets the lease
   * back too.
   */
  takeAndListen(): Promise<void>;
  release(): Promise<void>;
}

export function createDaemonLease(deps: DaemonLeaseDeps, core: DaemonCore): DaemonLease {
  const context: LeaseContext = { deps, core, holding: { lease: undefined } };

  return {
    takeAndListen(): Promise<void> {
      return takeLeaseAndListen(context);
    },
    release(): Promise<void> {
      return releaseLease(context.holding);
    },
  };
}
