import { isolationReason } from "./seat-isolation.policy.ts";
import type { ResourceBinding, SeatIsolation } from "./seat-isolation.port.ts";

import type { Resource } from "./seat-isolation.types.ts";
import { observed } from "./seat-resource-cleanup.service.ts";
import type { ResourceState } from "./seat-resource-state.service.ts";

async function inspect(state: ResourceState, id: string): Promise<void> {
  const spec = state.get(id).pinnedBackendSpec;
  if (spec.mode !== "openshell" || !state.live.has(id) || !state.canLaunch()) {
    return;
  }
  try {
    const found = await state.deps.provider.inspect(spec);
    if (!(state.live.has(id) && state.canLaunch())) {
      return;
    }
    if (found === undefined) {
      throw new Error("absence_unconfirmed");
    }
    const { reason: _reason, ...record } = state.get(id);
    if (record.lifecycleState === "active") {
      state.save(observed(record, found));
    }
  } catch (error) {
    if (state.live.has(id) && state.canLaunch()) {
      const { providerPhase: _phase, ...record } = state.get(id);
      state.save({ ...record, hasConfirmedProviderReadiness: false, reason: isolationReason(error) });
    }
  }
}
function refresh(state: ResourceState, id: string): Promise<void> {
  const running = state.inspections.get(id);
  if (running !== undefined) {
    return running;
  }
  const pending = inspect(state, id).finally(() => {
    state.inspections.delete(id);
  });
  state.inspections.set(id, pending);
  return pending;
}
function watch(state: ResourceState, id: string, remaining: number): void {
  if (!(state.canLaunch() && state.live.has(id)) || remaining <= 0) {
    return;
  }
  void refresh(state, id)
    .then(() => {
      if (
        remaining > 1 &&
        state.canLaunch() &&
        state.live.has(id) &&
        !state.get(id).hasConfirmedProviderReadiness
      ) {
        const timer = state.deps.clock.setTimer(OBSERVATION_MS, () => {
          state.timers.delete(id);
          watch(state, id, remaining - 1);
        });
        state.timers.set(id, timer);
      }
    })
    .catch((error: unknown) =>
      state.deps.logger.warn("isolation observation failed", { id, reason: isolationReason(error) }),
    );
}
function bind(state: ResourceState, id: string): void {
  state.live.add(id);
  if (state.get(id).mode === "openshell") {
    watch(state, id, OBSERVATIONS);
  }
}
function activate(state: ResourceState, binding: ResourceBinding): void {
  const { resourceId, episodeId, holderTerminalId } = binding;
  const record = state.get(resourceId);
  if (
    record.launchSeat !== binding.launchSeat ||
    record.scopeName !== binding.scopeName ||
    record.holderInstance !== binding.holderInstance ||
    (record.isHeldLaunch === true && (binding.holderInstance === undefined || holderTerminalId === undefined))
  ) {
    throw new Error("stale generation");
  }
  const held: { holderTerminalId?: number } = {};
  if (holderTerminalId !== undefined) {
    held.holderTerminalId = holderTerminalId;
  }
  state.move({ ...record, episodeId, ...held }, "active");
  state.release(resourceId);
  bind(state, resourceId);
}
function adopt(state: ResourceState, input: Parameters<SeatIsolation["adopt"]>[0]): boolean {
  const { identity, seat, terminal, holderInstance, episodeId, scope } = input;
  const { ledger } = state.deps;
  if (identity === undefined && (holderInstance === undefined || !ledger.holds(holderInstance, terminal))) {
    return true;
  }
  const record = identity && ledger.get(identity.resourceId);
  if (
    input.isDuplicate ||
    record === undefined ||
    !matchesDirectory(record, input.cwd) ||
    episodeId === undefined ||
    identity === undefined ||
    record.launchSeat !== seat ||
    holderInstance === undefined ||
    record.holderInstance !== holderInstance ||
    record.holderTerminalId !== terminal ||
    record.lifecycleState !== "active" ||
    record.mode !== identity.isolationMode ||
    record.profile !== identity.profileName ||
    record.episodeId !== episodeId ||
    record.scopeName !== scope ||
    record.containment !== state.deps.scopes.containment ||
    state.live.has(record.resourceId)
  ) {
    state.noteAmbiguous(holderInstance, terminal);
    // Even an old or unscoped row needs quarantine if a live tag explicitly names that resource.
    if (record !== undefined) {
      state.unverified.add(record.resourceId);
    }
    return false;
  }
  bind(state, record.resourceId);
  return true;
}

const OBSERVATIONS = 10;
const OBSERVATION_MS = 500;
function matchesDirectory(record: Resource, cwd: string): boolean {
  const spec = record.pinnedBackendSpec;
  if (spec.mode === "openshell") {
    return cwd === "/";
  }
  return cwd === `${spec.root}/workspace`;
}

export { activate, adopt, refresh };
