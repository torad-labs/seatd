import { isolationReason } from "./seat-isolation.policy.ts";

import type { ProviderObservation, Resource, RetirementEvidence } from "./seat-isolation.types.ts";

import type { ResourceState } from "./seat-resource-state.service.ts";

function observed(record: Resource, found: ProviderObservation): Resource {
  const spec = record.pinnedBackendSpec;
  if (spec.mode !== "openshell" || (spec.remoteObjectId !== undefined && spec.remoteObjectId !== found.id)) {
    throw new Error("ownership_mismatch");
  }
  return {
    ...record,
    pinnedBackendSpec: { ...spec, remoteObjectId: found.id },
    providerPhase: found.phase,
    hasConfirmedProviderReadiness:
      found.isReady || (record.lifecycleState !== "active" && record.hasConfirmedProviderReadiness),
  };
}

async function teardown(state: ResourceState, record: Resource): Promise<void> {
  const spec = record.pinnedBackendSpec;
  if (spec.mode === "ephemeral") {
    state.deps.files.remove(record.resourceId, spec);
    return;
  }
  // A failed preflight (including collision) never authorizes a remote delete.
  if (record.hasStartedLaunch !== true) {
    return;
  }
  const found = await state.deps.provider.inspect(spec);
  if (found === undefined) {
    if (spec.remoteObjectId !== undefined && record.hasRequestedDeletion !== true) {
      throw new Error("absence_unconfirmed");
    }
    return;
  }
  const pinned = state.save(observed(record, found)).pinnedBackendSpec;
  if (pinned.mode !== "openshell") {
    throw new Error("ownership_mismatch");
  }
  if (found.hasCleanupError) {
    throw new Error("cleanup_error");
  }
  // A deletion already in progress can finish before the very next authenticated lookup.
  if (found.phase === "Deleting") {
    return state.deps.provider.verifyDeletion(pinned);
  }
  if (found.isPending) {
    throw new Error("driver_operation_pending");
  }
  await state.deps.provider.remove(pinned, () => {
    state.save({ ...state.get(record.resourceId), hasRequestedDeletion: true });
  });
}
async function retire(state: ResourceState, record: Resource): Promise<void> {
  const id = record.resourceId;
  const retiring = state.move(record, "retiring");
  try {
    if (retiring.hasStartedLaunch === true && retiring.hasVerifiedLocalStop !== true) {
      if (
        retiring.scopeName === undefined ||
        retiring.containment !== state.deps.scopes.containment ||
        (await state.deps.scopes.stop(retiring.scopeName)) === "failed"
      ) {
        throw new Error("scope_unconfirmed");
      }
      state.save({ ...retiring, hasVerifiedLocalStop: true });
    }
    await teardown(state, state.get(id));
    state.move(state.get(id), "reclaimed");
  } catch (error) {
    state.move(state.get(id), "quarantined", { reason: isolationReason(error) });
  }
}
function cleanup(state: ResourceState, record: Resource): Promise<void> {
  const id = record.resourceId;
  const running = state.cleanups.get(id);
  if (running !== undefined) {
    return running;
  }
  const pending = retire(state, record).finally(() => {
    state.cleanups.delete(id);
  });
  state.cleanups.set(id, pending);
  return pending;
}
function ended(state: ResourceState, id: string, outcome: RetirementEvidence): void {
  const record = state.get(id);
  if (!(state.live.delete(id) || state.controllers.has(id))) {
    return;
  }
  state.stopWatching(id);
  state.release(id);
  if (outcome !== "confirmed") {
    state.move(record, "quarantined", { reason: outcome });
    return;
  }
  void cleanup(state, { ...record, hasVerifiedLocalStop: true }).catch((error: unknown) =>
    state.deps.logger.error("resource retirement failed", { id, reason: isolationReason(error) }),
  );
}
async function fail(state: ResourceState, id: string): Promise<void> {
  if (!state.controllers.has(id)) {
    return;
  }
  state.release(id);
  const record = state.get(id);
  if (record.lifecycleState === "failed") {
    return;
  }
  if (record.lifecycleState === "reserved") {
    state.move(record, "failed", { reason: "admission_refused" });
    return;
  }
  await cleanup(state, record);
}
function cannotAccountForHolder(state: ResourceState, record: Resource): boolean {
  if (record.isHeldLaunch !== true || record.hasVerifiedLocalStop === true) {
    return false;
  }
  const instance = state.deps.holderInstance();
  if (instance === undefined || state.unverified.has(record.resourceId)) {
    return true;
  }
  // An old snapshot has no instance. An unreadable tag at its terminal could still be its own.
  if (record.holderInstance !== undefined && record.holderInstance !== instance) {
    return false;
  }
  const terminals = state.ambiguous.get(instance);
  if (record.holderTerminalId === undefined) {
    return terminals !== undefined;
  }
  return terminals?.has(record.holderTerminalId) === true;
}
function retry(state: ResourceState, record: Resource): Promise<void> {
  const id = record.resourceId;
  if (record.reason === "holder_mismatch" || record.reason === "exit_unconfirmed") {
    return Promise.resolve();
  }
  if (
    state.live.has(id) ||
    state.controllers.has(id) ||
    state.cleanups.has(id) ||
    record.lifecycleState === "failed" ||
    record.lifecycleState === "reclaimed"
  ) {
    return Promise.resolve();
  }
  if (cannotAccountForHolder(state, record)) {
    if (record.lifecycleState !== "quarantined") {
      state.move(record, "quarantined", { reason: "holder_mismatch" });
    }
    return Promise.resolve();
  }
  let current = record;
  if (record.lifecycleState !== "reconciling") {
    current = state.move(record, "reconciling");
  }
  return cleanup(state, current);
}

export { ended, fail, observed, retry };
