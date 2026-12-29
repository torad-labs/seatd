import { expect, test } from "bun:test";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { profileSource } from "./isolation-config.service.ts";
import type { SeatIsolation } from "./seat-isolation.port.ts";
import { memoryResources } from "./seat-isolation.repository.memory.ts";
import type { ResourceRepository } from "./seat-isolation.repository.ts";
import { createIsolation } from "./seat-isolation.service.ts";
import type { ProviderObservation } from "./seat-isolation.types.ts";
import { createSeatScopesMemory } from "./seat-scopes.memory.ts";

const resourceId = "observed";
const launchSeat = "trial";
function unavailable(): never {
  throw new Error("this edge is unavailable");
}

function observing(clock: ManualClock): SeatIsolation {
  const ledger = memoryResources();
  const binary = parseAbsolutePath("/control");
  if (!binary.ok) {
    throw new Error("invalid test path");
  }
  ledger.reserve({
    resourceId,
    launchSeat,
    mode: "openshell",
    lifecycleState: "owned",
    cleanupStatus: "pending",
    createdAtMs: 0,
    updatedAtMs: 0,
    hasConfirmedProviderReadiness: false,
    configRevision: "1",
    pinnedBackendSpec: {
      mode: "openshell",
      sandboxName: "observed",
      ownershipMarker: resourceId,
      configRevision: "1",
      executable: binary.value,
      home: "/",
      gateway: "test",
      workspace: "trial",
      image: "guest:fixed",
      policy: "/policy",
      policyHash: "test",
      provisionTimeoutSeconds: 1,
      teardownTimeoutSeconds: 1,
    },
  });
  const service = serviceFor(ledger, { clock });
  service.activate({ resourceId, launchSeat, episodeId: 1 });
  return service;
}

function serviceFor(
  ledger: ResourceRepository,
  options: { clock?: ManualClock; instance?: string },
): SeatIsolation {
  const { clock = createManualClock(), instance } = options;
  const logger = createMemoryLogger();
  const profiles = profileSource(
    { read: (): undefined => undefined, executable: unavailable, policy: unavailable, digest: unavailable },
    { logger, platform: "linux-x64", home: "/" },
  );
  return createIsolation({
    clock,
    logger,
    ledger,
    profiles,
    files: { plan: unavailable, create: unavailable, remove: unavailable },
    scopes: createSeatScopesMemory({ isCapping: true }),
    ids: { token: unavailable, uuid: unavailable },
    declared: (): boolean => false,
    isHolderEnabled: instance !== undefined,
    holderInstance: (): string | undefined => instance,
    provider: {
      program: unavailable,
      preflight: unavailable,
      remove: unavailable,
      verifyDeletion: unavailable,
      inspect: (): Promise<ProviderObservation> =>
        Promise.resolve({
          id: "remote",
          phase: "Provisioning",
          isReady: false,
          isPending: true,
          hasCleanupError: false,
        }),
    },
  });
}

test("a pending readiness timer is released immediately on retirement", async () => {
  const clock = createManualClock();
  const service = observing(clock);
  await service.status({ resourceId });
  expect(clock.pendingTimers).toBe(1);
  service.ended(resourceId, "exit_unconfirmed");
  expect(clock.pendingTimers).toBe(0);
  await service.drain();
});

test("drain cancels a pending readiness timer immediately", async () => {
  const clock = createManualClock();
  const service = observing(clock);
  await service.status({ resourceId });
  expect(clock.pendingTimers).toBe(1);
  service.beginDrain();
  expect(clock.pendingTimers).toBe(0);
  await service.drain();
});

test("a readiness observation in flight cannot rearm its timer during drain", async () => {
  const clock = createManualClock();
  const service = observing(clock);
  await service.status({ resourceId });
  expect(clock.runNextTimer()).toBe(true);
  service.beginDrain();
  await service.drain();
  expect(clock.pendingTimers).toBe(0);
});

test("an unreadable legacy terminal stays quarantined without blocking native ID reuse", async () => {
  const ledger = memoryResources();
  ledger.reserve({
    resourceId,
    launchSeat,
    mode: "ephemeral",
    pinnedBackendSpec: { mode: "ephemeral", root: "/former" },
    configRevision: "1",
    lifecycleState: "active",
    cleanupStatus: "active",
    createdAtMs: 0,
    updatedAtMs: 0,
    hasConfirmedProviderReadiness: false,
    hasStartedLaunch: true,
    isHeldLaunch: true,
    holderTerminalId: 1,
  });
  const current = serviceFor(ledger, { instance: "current" });
  current.unrecognized("current", 1);
  await current.recover();
  expect(ledger.get(resourceId)?.reason).toBe("holder_mismatch");

  const next = serviceFor(ledger, { instance: "next" });
  const seat = parseSeatName("native");
  const cwd = parseAbsolutePath("/");
  if (!(seat.ok && cwd.ok)) {
    throw new Error("invalid native seat fixture");
  }
  const isAccepted = next.adopt({
    identity: undefined,
    holderInstance: "next",
    terminal: 1,
    seat: seat.value,
    episodeId: 2,
    cwd: cwd.value,
    scope: undefined,
    isDuplicate: false,
  });
  expect(isAccepted).toBe(true);
  await next.reconcile({ resourceId });
  expect(ledger.get(resourceId)?.reason).toBe("holder_mismatch");
});
