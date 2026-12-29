import type { JournalKind } from "#kernel/journal.repository.ts";
import { formatPrincipal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import { classificationOf } from "#kernel/seat-classification.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { NO_REPLY_FIELDS } from "./episode-extensions.port.ts";
import { judgeProvider, type ProviderVerdict, refusalClassOf } from "./provider-trust.policy.ts";
import type { SeatRecord, SeatTransition, SpawnRequest } from "./seat.types.ts";
import { describeCapacityRefusal, isCapacityOpen } from "./seat-capacity.policy.ts";
import { capacityCount } from "./seat-capacity.service.ts";
import {
  type Admission,
  appendJournal,
  type SeatCore,
  type SeatGeneration,
  type SeatRuntime,
} from "./seat-core.service.ts";
import { dispatch, runAdmissionEffects } from "./seat-dispatch.service.ts";
import { placeOfScopedLeader } from "./seat-leader-life.service.ts";
import { transitionSeat } from "./seat-lifecycle.machine.ts";
import { endedSeatCalled, isCalledByAnotherSeat } from "./seat-names.service.ts";
import type { ExternalLaunch } from "./seat-pipe.port.ts";
import { noPressure } from "./seat-pressure.service.ts";
import type { SpawnFailure } from "./seat-service-deps.port.ts";
import { retryPendingStamps } from "./seat-stamps.service.ts";
import { scanSurvivors } from "./seat-survivors.service.ts";

type TrustedProvider = Extract<ProviderVerdict, { readonly kind: "trusted" }>;

/** What the capacity and trust checks let a spawn through with: the provider, and the machine's admission. */
interface Approval {
  readonly provider: TrustedProvider;
  readonly admission: SeatTransition;
}

/**
 * A scoped seat whose leader ended with no exit heard would hold its name and its slot forever. A killed one too: its
 * kill waits for an exit that never comes. Checked only where a spawn would be refused, or waits for the seat to end
 * (`server/Dispatch.kt:539-547,825-833`; `pty/Lifecycle.kt:1508-1531`). Only a proof that the leader's life ended ends
 * the seat: not a leader that moved to another scope, nor an answer the host cannot give. Nor does that proof end a live
 * seat between two programs, whose next one is still to start. A killed seat runs no next one, so it frees its name then
 * too.
 */
function reconcileVanished(core: SeatCore, seat: SeatName): void {
  const runtime = core.runtimes.get(seat);
  if (runtime === undefined || placeOfScopedLeader(core, seat) !== "ended") {
    return;
  }
  const isLive = core.deps.registry.get(seat)?.state.kind === "live";
  if (isLive && runtime.process?.isBeingReplaced?.() === true) {
    return;
  }
  dispatch({ core, seat, runtime }, { kind: "leaderVanished" });
}

function journalRejection(
  core: SeatCore,
  request: SpawnRequest,
  rejection: { kind: JournalKind; failureClass: string; detail: string },
): void {
  const marker = `${formatPrincipal(request.requester)}\u0000${rejection.failureClass}`;
  if (core.rejectionMarkers.has(marker)) {
    return;
  }
  core.rejectionMarkers.add(marker);
  appendJournal(core, rejection.kind, {
    seat: request.seat,
    episode: undefined,
    body: { detail: rejection.detail },
  });
}

/**
 * A settled seat of the same name is reaped, so a respawn takes its place, and so is a settled seat renamed to it,
 * so the new episode runs under the name the old one was called by (docs/architecture.md section 5).
 */
function reapSettledName(core: SeatCore, seat: SeatName): void {
  reapSettled(core, seat);
  const renamed = endedSeatCalled(core, seat);
  if (renamed !== undefined) {
    reapSettled(core, renamed);
  }
}

function reapSettled(core: SeatCore, seat: SeatName): void {
  const existing = core.deps.registry.get(seat);
  const existingRuntime = core.runtimes.get(seat);
  if (existing?.state.kind === "settled" && existingRuntime !== undefined) {
    dispatch({ core, seat, runtime: existingRuntime }, { kind: "reaped" });
  }
}

/** The name and the label a spawn asks for, refused when either is taken. */
function refuseTakenName(core: SeatCore, request: SpawnRequest): SpawnFailure | undefined {
  const { seat } = request;
  if (core.deps.registry.get(seat) !== undefined || isCalledByAnotherSeat(core, seat)) {
    return { kind: "alreadyLive", seat };
  }
  const label = request.episodeLabel;
  if (label === undefined) {
    return undefined;
  }
  // A label stays taken while its episode's stamp waits to be written, since the episode is
  // still open on disk. Writing the waiting stamps first frees it the moment storage takes them.
  retryPendingStamps(core);
  if (core.deps.episodes.hasLabel(label)) {
    return { kind: "labelTaken", label };
  }
  return undefined;
}

/** Capacity is judged before trust, so a refusal costs no provider resolution (`server/Dispatch.kt:639-652`). */
function judgeWhenOpen(core: SeatCore, request: SpawnRequest, isOpen: boolean): ProviderVerdict | undefined {
  if (!isOpen) {
    return undefined;
  }
  // The guest executable lives in the image. Only the pinned control binary runs here.
  if (request.isolation?.isolationMode === "openshell" && request.workDir !== undefined) {
    return { kind: "trusted", executable: request.workDir, isShell: false };
  }
  return judgeProvider(request.provider, core.deps.trust, {
    workDir: request.workDir ?? core.deps.limits.defaultWorkDir,
    env: request.env,
  });
}

/**
 * Asks the machine whether the spawn is admitted, and refuses it, journaling the refusal, when it is not. A launch
 * that adopts a surviving scope is judged without that scope among the survivors: it moves to this daemon's seats.
 */
function judgeAdmission(
  core: SeatCore,
  request: SpawnRequest,
  adoptedScope: ScopeName | undefined,
): Result<Approval, SpawnFailure> {
  const { seat } = request;
  const count = capacityCount(core, { adoptedScope });
  const isOpen = isCapacityOpen(count);
  const verdict = judgeWhenOpen(core, request, isOpen);
  const admission = transitionSeat(
    { kind: "absent", seat },
    {
      kind: "spawnRequested",
      isIsolated: request.isolation !== undefined,
      at: core.deps.clock.monotonicMs(),
      isCapacityOpen: isOpen,
      isProviderTrusted: verdict?.kind === "trusted",
      scopeStops: core.deps.limits.scopeStops,
    },
  );
  const refusal = admission.effects.find((effect) => effect.kind === "refuseSpawn");
  if (refusal?.refusal === "capacityExhausted") {
    const detail = describeCapacityRefusal(count, (scopes) => core.deps.scopes.reclaimCommandOf(scopes));
    journalRejection(core, request, {
      kind: "spawn_rejected_capacity",
      failureClass: "capacity-exhausted",
      detail,
    });
    return err({ kind: "capacityExhausted", detail });
  }
  if (verdict === undefined || verdict.kind !== "trusted") {
    const failureClass = refusalClassOf(verdict);
    const detail = `provider ${failureClass}: ${request.provider}`;
    journalRejection(core, request, { kind: "spawn_rejected_provider", failureClass, detail });
    return err({ kind: "providerUntrusted", detail });
  }
  return ok({ provider: verdict, admission });
}

/** Registers the admitted seat and runs the machine's admission effects, minting its token. */
function registerAdmitted(
  core: SeatCore,
  request: SpawnRequest,
  admitted: { readonly approval: Approval; readonly external: ExternalLaunch | undefined },
): Admission {
  const { seat } = request;
  const { admission, provider } = admitted.approval;
  const runtime: SeatRuntime = {
    launched: undefined,
    process: undefined,
    token: undefined,
    extensionFields: NO_REPLY_FIELDS,
    isScreenOpen: false,
    isFeeding: false,
    stopTimer: undefined,
    pendingStop: undefined,
    labels: request.labels,
    classification: classificationOf(request),
    replay: undefined,
    checkpointedRevision: undefined,
    request,
    workDir: request.workDir ?? core.deps.limits.defaultWorkDir,
    isRetainedOnExit: request.shouldRemainOnExit === true,
    outputLog: undefined,
    external: admitted.external,
    pressure: noPressure(),
  };
  const record: SeatRecord = {
    seat,
    state: admission.state,
    executable: provider.executable,
    isShell: provider.isShell,
    pid: undefined,
    episode: undefined,
    episodeLabel: request.episodeLabel,
    isKillRequested: false,
  };
  const generation: SeatGeneration = { core, seat, runtime };
  core.runtimes.set(seat, runtime);
  core.deps.registry.put(record);
  const effected = runAdmissionEffects(generation, { record, effects: admission.effects });
  core.deps.registry.put(effected);
  core.facts.changed({ ...record, state: { kind: "absent", seat } }, effected);
  return ok({ runtime });
}

function conflictsWithIsolation(core: SeatCore, seat: SeatName): boolean {
  const runtime = core.runtimes.get(endedSeatCalled(core, seat) ?? seat);
  return (
    core.deps.isolation?.pending(seat) === true ||
    (runtime?.request?.isolation !== undefined && runtime.isRetainedOnExit)
  );
}

function hasStuckSeatNamed(core: SeatCore, seat: SeatName): boolean {
  if (core.deps.registry.get(seat)?.state.kind === "stuck") {
    return true;
  }
  const renamed = endedSeatCalled(core, seat);
  return renamed !== undefined && core.deps.registry.get(renamed)?.state.kind === "stuck";
}

/**
 * At the ceiling, asks again what may have freed a slot without telling: a survivor or stuck scope that ended, and a
 * seat whose leader ended unheard. Once a scan has answered, rescan only when survivors or stuck scopes hold slots,
 * so a flood of refusals at a ceiling this daemon's live seats hold asks the containment nothing
 * (`server/Dispatch.kt:866-884`).
 */
async function reconcileAtCeiling(
  core: SeatCore,
  options: { readonly adoptedScope?: ScopeName | undefined; readonly isScanned: boolean },
): Promise<void> {
  const count = capacityCount(core, options);
  if (isCapacityOpen(count)) {
    return;
  }
  const hasStuckOccupant = count.occupied.some((state) => state.kind === "stuck");
  if (!options.isScanned && (count.survivors.length > 0 || hasStuckOccupant)) {
    await scanSurvivors(core);
  }
  for (const record of core.deps.registry.live()) {
    reconcileVanished(core, record.seat);
  }
}

/**
 * The awaited half of a spawn: everything that asks the host's containment happens before admission. `adoptedScope`
 * is the surviving scope a launch registers its running process in again, which holds its own slot already.
 */
export async function prepareAdmission(
  core: SeatCore,
  seat: SeatName,
  options: { readonly adoptedScope?: ScopeName | undefined } = {},
): Promise<void> {
  // The first spawn waits on the baseline scan, and while no scan has answered every spawn scans
  // again: a failed scan is unknown, never an empty fleet (`server/Dispatch.kt:876-884`). A spawn for
  // a stuck seat's name also scans, so a wedged scope that has since emptied frees its name at once.
  const isScanned = !core.isSurvivorSetKnown || hasStuckSeatNamed(core, seat);
  if (isScanned) {
    await scanSurvivors(core);
  }
  reconcileVanished(core, seat);
  await reconcileAtCeiling(core, { ...options, isScanned });
}

/**
 * What a spawn asks the host's containment before it is judged, for a caller that names no seat: a caller waiting for
 * a slot asks it as it arrives and again while it waits, so it learns of a slot no seat's transition announces.
 */
export async function prepareCapacity(core: SeatCore): Promise<void> {
  const isScanned = !core.isSurvivorSetKnown;
  if (isScanned) {
    await scanSurvivors(core);
  }
  await reconcileAtCeiling(core, { isScanned });
}

/**
 * The synchronous half: decide, mint and register, with no await between the checks and the record.
 * From here the seat holds its name and its slot while its launch is awaited.
 */
export function admit(
  core: SeatCore,
  request: SpawnRequest,
  options: { readonly external?: ExternalLaunch | undefined } = {},
): Admission {
  if (core.isDraining) {
    return err({ kind: "shuttingDown" });
  }
  const { isolation } = core.deps;
  if (request.isolation !== undefined && (isolation === undefined || isolation.declared(request.seat))) {
    return err({ kind: "alreadyLive", seat: request.seat });
  }
  if (request.isolation === undefined && conflictsWithIsolation(core, request.seat)) {
    return err({ kind: "alreadyLive", seat: request.seat });
  }
  reapSettledName(core, request.seat);
  const taken = refuseTakenName(core, request);
  if (taken !== undefined) {
    return err(taken);
  }
  const approval = judgeAdmission(core, request, options.external?.scope?.scope);
  if (!approval.ok) {
    return approval;
  }
  // No await between winning admission, reserving this precise generation and registering the name.
  if (request.isolation !== undefined) {
    isolation?.reserve(request.seat, request.isolation, { outputLog: request.outputLog });
  }
  return registerAdmitted(core, request, { approval: approval.value, external: options.external });
}

export { reconcileVanished };
