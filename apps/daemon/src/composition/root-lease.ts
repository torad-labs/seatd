import type { HostPlatform } from "@seatd/host/host-platform";
import type { HeldLease, LeaseRefused, SocketLease } from "@seatd/host/socket-lease.port";
import { ensureRootFolder, prepareRootFolder } from "#adapters/host-files/root-folder.adapter.ts";
import type { DaemonExitCode } from "#features/daemon/daemon.service.ts";
import { ROOT_REFUSED_EXIT } from "#features/daemon/daemon.types.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { DaemonConfig } from "./daemon-config.ts";
import { deferStep } from "./disposal-steps.ts";

/** What sits at the socket in these refusals stays there until a person acts, since the daemon never removes it. */
const NOT_OURS: ReadonlySet<LeaseRefused["reason"]> = new Set(["livePeer", "foreignOwner", "notASocket"]);

function idempotentLease(inner: HeldLease): HeldLease {
  let isReleased = false;
  return {
    [Symbol.asyncDispose]: async (): Promise<void> => {
      if (isReleased) {
        return;
      }
      isReleased = true;
      await inner[Symbol.asyncDispose]();
    },
  };
}

/**
 * Hands the single-instance lease already acquired ahead of storage to the daemon lifecycle once,
 * and ensures stack disposal releases it if startup fails or the daemon exits without releasing it.
 */
function createPreAcquiredLease(held: HeldLease, stack: AsyncDisposableStack): SocketLease {
  const box = { lease: idempotentLease(held) };
  let isHandedOver = false;
  deferStep(stack, "the single-instance lease", async (): Promise<void> => {
    await box.lease[Symbol.asyncDispose]();
  });
  return {
    acquire: (socketPath: string): Promise<Result<HeldLease, LeaseRefused>> => {
      if (!isHandedOver) {
        isHandedOver = true;
        return Promise.resolve(ok(box.lease));
      }
      return Promise.resolve(
        err({
          reason: "held",
          detail: `the single-instance lease for ${socketPath} was already handed to this daemon`,
        }),
      );
    },
  };
}

/**
 * The single-instance lease, taken before anything in the root changes, so a start refused on a root another program
 * holds leaves that folder's mode as it was (#157); the folder is made owner-only once the lease is held.
 */
export async function leaseRoot(
  config: DaemonConfig,
  edges: { readonly leases: SocketLease; readonly logger: Logger; readonly stack: AsyncDisposableStack },
): Promise<Result<SocketLease, LeaseRefused>> {
  ensureRootFolder(config.rootDir);
  const acquired = await edges.leases.acquire(config.socketPath);
  if (!acquired.ok) {
    edges.logger.error("socket lease refused", {
      reason: acquired.error.reason,
      detail: acquired.error.detail,
    });
    return err(acquired.error);
  }
  const lease = createPreAcquiredLease(acquired.value, edges.stack);
  prepareRootFolder(config.rootDir);
  return ok(lease);
}

/** What a run ends with: the daemon's own code, or the code of a start refused on a root that is not its own. */
export type RootExitCode = DaemonExitCode | typeof ROOT_REFUSED_EXIT;

/**
 * The code a start refused its lease exits with, so the service manager starts it again only when that can help. A
 * lease another seatd holds is let go when that process ends, so it exits 1 and is tried again. A root whose socket is
 * not seatd's exits `ROOT_REFUSED_EXIT`, which seatd.service's RestartPreventExitStatus names; launchd has no such key
 * and starts a KeepAlive job again after any code but 0, so a daemon launchd runs exits 0 there, and its log says why.
 */
export function refusedExitOf(
  refused: LeaseRefused,
  host: { readonly platform: HostPlatform; readonly service: { readonly isManaged: boolean } },
): RootExitCode {
  if (!NOT_OURS.has(refused.reason)) {
    return 1;
  }
  if (host.platform === "darwin" && host.service.isManaged) {
    return 0;
  }
  return ROOT_REFUSED_EXIT;
}
