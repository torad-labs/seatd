import { createTestRoot, type TestRoot } from "#composition/test-root.ts";
import type { RecoveryScope } from "#features/daemon/seat-recovery.repository.ts";
import type { SeatScopes } from "#features/seats/seat-scopes.port.ts";
import { readSeatTag } from "#features/seats/seat-tag.policy.ts";
import type { MemoryTerminal, TerminalHolderMemory } from "#features/seats/terminal-holder.memory.ts";
import type { HolderConnection } from "#features/seats/terminal-holder.port.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { awaitValue } from "./_awaits.ts";
import { type DaemonHome, drive, unwrap } from "./_harness.ts";
import {
  interceptSpawns,
  interruptedSeat,
  type MemoryHolderRig,
  SEAT,
  withStorage,
} from "./_memory-holder-rig.ts";

/** Models a crash after the holder accepted a spawn, before the daemon received its successful reply. */
export function loseAcceptedSpawnReply(holder: TerminalHolderMemory): () => boolean {
  let isAccepted = false;
  interceptSpawns(holder, async (spawn, request) => {
    const started = await spawn(request);
    if (!started.ok || isAccepted) {
      return started;
    }
    isAccepted = true;
    return Promise.withResolvers<Awaited<ReturnType<HolderConnection["spawn"]>>>().promise;
  });
  return (): boolean => isAccepted;
}

export function recoveryAttemptOf(terminal: MemoryTerminal): string {
  const { recoveryAttempt } = unwrap(readSeatTag(terminal.spawn.tag));
  if (recoveryAttempt === undefined) {
    throw new Error("the automatic restoration was not identified in holder metadata");
  }
  return recoveryAttempt;
}

/** Models intent left behind when a daemon crashes after opening the episode and before acknowledgement. */
export function rememberRecoveryAttempt(
  home: DaemonHome,
  seat: string,
  options: { readonly attempt: string },
): Promise<void> {
  return withStorage(home.rootDir, ({ recovery }) => {
    const name = unwrap(parseSeatName(seat));
    recovery.enqueue([name]);
    recovery.beginAttempt(name, options.attempt);
  });
}

export function cancelledRecoveryScopes(home: DaemonHome): Promise<readonly RecoveryScope[]> {
  return withStorage(home.rootDir, ({ recovery }) => recovery.listCancelledScopes());
}

export function recoveryRoot(
  home: DaemonHome,
  holder: TerminalHolderMemory,
  options: { readonly scopes: SeatScopes; readonly bootId: string },
): Promise<TestRoot> {
  return createTestRoot({
    rootDir: home.rootDir,
    providerBinDir: home.providerBinDir,
    storage: "sqlite-file",
    holder: () => holder,
    ...options,
  });
}

export async function cancelAcceptedRecovery(
  rig: MemoryHolderRig,
  scopes: SeatScopes,
  options: { readonly bootId: string },
): Promise<{ home: DaemonHome; holder: TerminalHolderMemory; intent: RecoveryScope }> {
  const { home, holder } = await interruptedSeat(rig);
  const wasAccepted = loseAcceptedSpawnReply(holder);
  const daemon = await rig.bootOver(home, holder, { scopes, ...options });
  await awaitValue(daemon, () => wasAccepted() || undefined, { what: "an accepted scoped restoration" });
  unwrap(await daemon.host.undeclare(SEAT));
  const [intent] = await cancelledRecoveryScopes(home);
  if (intent === undefined) {
    throw new Error("the scoped attempt was not persisted for cleanup");
  }
  daemon.root.signals.fail(new Error("crash before the scoped episode opened"));
  await drive(daemon.root, daemon.exited);
  await daemon.stop();
  return { home, holder, intent };
}
