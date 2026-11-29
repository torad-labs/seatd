import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { createSeatScopesMemory } from "#features/seats/seat-scopes.memory.ts";
import type { ScopeStopOutcome } from "#features/seats/seat-scopes.port.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { drive, unwrap } from "./_harness.ts";
import { memoryHolderRig, SEAT } from "./_memory-holder-rig.ts";
import { cancelAcceptedRecovery, cancelledRecoveryScopes, recoveryRoot } from "./_recovery-crash-rig.ts";

const cleanups = createCleanups();
const rig = memoryHolderRig(cleanups);
const TEST_TIMEOUT_MS = 30_000;
const BOOT_ID = "orphan-descendant-cleanup-boot";
const FAILED_STOP_ATTEMPTS = 1000;

setDefaultTimeout(TEST_TIMEOUT_MS);
afterEach(cleanups.runAll);

describe("cancelled restoration scope cleanup", () => {
  test("a descendant's scope survives leader death and a cleanup crash, then is stopped on the next start", async () => {
    const scopes = createSeatScopesMemory({ isCapping: true });
    const { home, holder, intent } = await cancelAcceptedRecovery(rig, scopes, { bootId: BOOT_ID });
    const stopping = Promise.withResolvers<ScopeName>();
    const interrupted = await recoveryRoot(home, holder, {
      bootId: BOOT_ID,
      scopes: {
        ...scopes,
        stop: (stoppingScope: ScopeName): Promise<ScopeStopOutcome> => {
          stopping.resolve(stoppingScope);
          return Promise.withResolvers<ScopeStopOutcome>().promise;
        },
      },
    });
    const exited = interrupted.run();
    cleanups.add(async (): Promise<void> => {
      interrupted.signals.fail(new Error("fixture cleanup"));
      await drive(interrupted, exited);
      await interrupted[Symbol.asyncDispose]();
    });
    const scope = await stopping.promise;
    scopes.loseLeader(scope);
    expect(holder.terminals.filter((terminal) => terminal.isOpen)).toEqual([]);
    expect(scopes.running).toContain(scope);
    expect(intent.scope).toBe(scope);
    interrupted.signals.fail(new Error("crash while the descendant scope stop is pending"));
    await drive(interrupted, exited);
    await interrupted[Symbol.asyncDispose]();
    expect(await cancelledRecoveryScopes(home)).toHaveLength(1);
    await rig.bootOver(home, holder, { scopes, bootId: BOOT_ID });
    expect(scopes.stops).toContain(scope);
    expect(scopes.running).not.toContain(scope);
    expect(await cancelledRecoveryScopes(home)).toEqual([]);
  });
});

describe("an explicit launch beside older scope cleanup", () => {
  test("starting a new scoped generation preserves cleanup of the older cancelled scope", async () => {
    const scopes = createSeatScopesMemory({ isCapping: true });
    const { home, holder, intent } = await cancelAcceptedRecovery(rig, scopes, { bootId: BOOT_ID });
    scopes.failNextStops(FAILED_STOP_ATTEMPTS);
    const next = await rig.bootOver(home, holder, { scopes, bootId: BOOT_ID });
    const started = unwrap(await next.host.start({ seat: SEAT, provider: "/bin/sh", workDir: home.rootDir }));
    expect(await cancelledRecoveryScopes(home)).toHaveLength(1);
    scopes.failNextStops(0);
    await awaitValue(next, () => !scopes.running.includes(intent.scope) || undefined, {
      what: "older descendant scope cleaned up",
    });
    expect(scopes.running).toHaveLength(1);
    expect(unwrap(await next.host.alive(SEAT)).isAlive).toBe(true);
    expect(unwrap(await next.host.list()).seats).toContainEqual(
      expect.objectContaining({ pid: started.pid }),
    );
    expect(await cancelledRecoveryScopes(home)).toEqual([]);
  });
});
