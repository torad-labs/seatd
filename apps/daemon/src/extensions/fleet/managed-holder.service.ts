import type { ManagedTakeover } from "@seatd/protocol/managed-launch-fields";
import type { ManagedLaunch, ManagedRequest } from "@seatd/protocol/managed-pipes";
import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import type { ClientPrincipal } from "#kernel/principal.ts";
import { err, ok } from "#kernel/result.ts";
import type { ExtensionWaits } from "#server/verb-extension.port.ts";
import type { Launch, Registration } from "./managed.port.ts";
import { busy } from "./managed-dispatch.service.ts";
import { released } from "./managed-holder-end.service.ts";
import { RUNNING } from "./managed-launch.service.ts";
import { liveEpisode, observe } from "./managed-observation.service.ts";
import type { Ensure } from "./managed-openings.service.ts";
import { freeSeat, isOwn, scopeProblem } from "./managed-reservation.service.ts";
import { endRestoring } from "./managed-restore.service.ts";
import type { ManagedUsage } from "./managed-usage.service.ts";
import { type Context, type Reply, refuse } from "./managed-work.service.ts";
import type { ManagedDeps } from "./task-store.port.ts";

interface Tools {
  readonly ensure: Ensure;
  readonly usage: ManagedUsage;
  readonly waits: ExtensionWaits;
}

function holderOf(open: readonly Registration[], session: string): Registration | undefined {
  return open.find((row) => row.request.session === session);
}
function named(holder: Registration): string {
  const { session, launchKey, status } = holder.receipt;
  return `session ${session} is held by launch ${launchKey} (${status})`;
}
function takeOverWords(launchKey: string): string {
  return `launch with "takeOver": ${JSON.stringify(launchKey)} to end it and start this one`;
}
/** Whether `send` reaches a holder, now or once it is ready: its program is starting or runs, or it comes back. */
function canSend(holder: Registration): boolean {
  const { status, restore } = holder.receipt;
  const isBack = restore !== undefined && restore.state !== "ended" && status !== "retiring";
  return RUNNING.has(status) || isBack;
}
function heldWords(holder: Registration): string {
  const { session, launchKey } = holder.request;
  const { status } = holder.receipt;
  const { cancelling } = holder;
  if (cancelling !== undefined && (status === "settled" || status === "failed")) {
    return `${named(holder)} until the cancel of its work ${cancelling} is done: cancel that work again, then launch`;
  }
  if (!canSend(holder)) {
    return `${named(holder)}: ${takeOverWords(launchKey)}`;
  }
  const message = `{"op":"send","session":${JSON.stringify(session)},"id":ID,"text":TEXT}`;
  return `${named(holder)}: send it a message with ${message}, or ${takeOverWords(launchKey)}`;
}
function seatWords(open: readonly Registration[], seat: string, caller: ClientPrincipal): string {
  const holder = open.find((row) => row.seat === seat);
  if (holder === undefined) {
    return `seat ${seat} is running already, or is no name a managed seat can take: name another seat`;
  }
  if (!isOwn(holder, caller)) {
    return `seat ${seat} is held by another owner's launch`;
  }
  return `seat ${seat} is held by launch ${holder.request.launchKey}: inspect that launch, send to it, or retire it first`;
}
function names(request: Launch, holder: Registration, caller: ClientPrincipal): boolean {
  return holder.request.launchKey === request.takeOver && isOwn(holder, caller);
}
function canSeat(
  deps: ManagedDeps,
  open: readonly Registration[],
  request: Launch,
  holder: Registration,
): boolean {
  if (request.seat === holder.seat) {
    return true;
  }
  const isHeld = open.some((row) => row.seat === request.seat);
  return freeSeat(deps, request.seat) !== undefined && !isHeld;
}
/** Reveal launch keys only to their owner. A valid takeover can still be blocked by a seat conflict. */
function whyTaken(ctx: Context, request: Launch): string {
  const { deps, store, caller } = ctx;
  const { session, seat } = request;
  const open = store.openLaunches();
  const holder = holderOf(open, session);
  if (holder === undefined || (names(request, holder, caller) && !canSeat(deps, open, request, holder))) {
    return seatWords(open, seat, caller);
  }
  if (!isOwn(holder, caller)) {
    return `session ${session} is held by another owner's launch`;
  }
  return heldWords(observe(deps, store, holder));
}

type Fence = Pick<PipeAction, "expectedChild" | "expectedGeneration">;
/** The child and generation an action for a launch expects, as the launch's receipt has them. */
function fenceOf(receipt: Pick<ManagedLaunch, "child" | "generation">): Fence {
  const { child, generation } = receipt;
  return {
    ...(child !== undefined && { expectedChild: child }),
    ...(generation !== undefined && { expectedGeneration: generation }),
  };
}
/**
 * Whether a reply ran in a launch, by its launcher's own word: a drain says whether a turn is open (`isTurnOpen`). A launcher
 * that cannot tell says nothing of it: its adapter follows no turns, or a turn may be about to open. Nothing is said
 * either of a launch that is not ready, or whose launcher does not answer. A launch whose program has ended runs none.
 */
async function turnOf(deps: ManagedDeps, record: Registration): Promise<ManagedTakeover["turn"]> {
  const { status } = record.receipt;
  if (status === "exited") {
    return "idle";
  }
  if (status !== "ready" || !liveEpisode(deps, record)) {
    return "unknown";
  }
  const key = { sender: record.seat, id: `daemon:takeover:${deps.io.ids.uuid()}` };
  const action: PipeAction = {
    ...key,
    source: record.source,
    ...fenceOf(record.receipt),
    class: "control",
    kind: "drain",
    payload: {},
  };
  try {
    let receipt = await deps.io.exchange(record, { action });
    // Admission answers before the drain has looked. Its result is on record by the time a lookup is answered.
    if (receipt?.outcome === "accepted") {
      receipt = await deps.io.exchange(record, { lookup: key });
    }
    // Only a launcher that looked and said so is taken at its word, for an open turn and for none.
    let isTurnOpen: boolean | undefined;
    if (receipt?.outcome === "applied") {
      isTurnOpen = receipt.drain?.isTurnOpen;
    }
    if (isTurnOpen === true) {
      return "running";
    }
    if (isTurnOpen === false) {
      return "idle";
    }
    return "unknown";
  } catch (error) {
    deps.io.logger.warn("a session's holder did not say whether a reply ran in it", {
      seat: record.seat,
      error,
    });
    return "unknown";
  }
}

function takeoverTarget(ctx: Context, request: Launch): Registration | undefined {
  const { deps, store, caller } = ctx;
  const open = store.openLaunches();
  const holder = holderOf(open, request.session);
  if (
    holder !== undefined &&
    store.launch(request.launchKey) === undefined &&
    scopeProblem(deps, request) === undefined &&
    names(request, holder, caller) &&
    canSeat(deps, open, request, holder)
  ) {
    return holder;
  }
}

interface Taken {
  readonly ended: ManagedTakeover;
  readonly isGone: boolean;
}
async function takeOver(ctx: Context, request: Launch, tools: Tools): Promise<Taken | undefined> {
  const { deps, store } = ctx;
  const first = takeoverTarget(ctx, request);
  if (first === undefined) {
    return;
  }
  const { launchKey } = first.request;
  tools.usage.follow(first);
  await tools.ensure(store, first, false);
  const asked = observe(deps, store, store.launch(launchKey) ?? first);
  let turn = await turnOf(deps, asked);
  // Recheck both session and seat after the awaits, before ending anything.
  const holder = takeoverTarget(ctx, request);
  if (holder === undefined) {
    return;
  }
  const { episode } = holder.receipt;
  if (episode !== asked.receipt.episode) {
    // It came back meanwhile. Nothing was asked of the episode that is ended.
    turn = "unknown";
  }
  endRestoring(store, launchKey, "its session was taken over");
  const ending = { deps, store, waits: tools.waits };
  let isGone = false;
  try {
    const last = await released(ending, holder);
    isGone = last.receipt.status !== "retiring";
  } catch (error) {
    deps.io.logger.warn("a session's holder was not ended in full", { seat: holder.seat, error });
  }
  tools.usage.follow(store.launch(launchKey) ?? holder);
  return { ended: { launchKey, ...(episode !== undefined && { episode }), turn }, isGone };
}

function about({ episode, turn }: ManagedTakeover): string {
  if (episode === undefined) {
    return `(reply ${turn})`;
  }
  return `(episode ${episode}, reply ${turn})`;
}
function withEnded(answer: Reply, ended: ManagedTakeover): Reply {
  if (answer.ok) {
    return ok({ ...answer.value, tookOver: ended });
  }
  const reason = `${answer.error.reason}; launch ${ended.launchKey} was ended first ${about(ended)}`;
  return err({ ...answer.error, reason });
}
/** Report the takeover on this call only, including when the replacement fails. Never persist it for replay. */
async function takingOver(
  ctx: Context,
  request: ManagedRequest,
  options: { readonly tools: Tools; run(): Promise<Reply> },
): Promise<Reply> {
  if (request.op !== "launch" || request.takeOver === undefined) {
    return await options.run();
  }
  const taken = await takeOver(ctx, request, options.tools);
  if (taken === undefined) {
    return await options.run();
  }
  const { ended, isGone } = taken;
  if (!isGone) {
    const state = `launch ${ended.launchKey} is being ended and is not gone yet ${about(ended)}`;
    return refuse(`${state}: the same launch again finishes it and starts in its place`);
  }
  try {
    return withEnded(await options.run(), ended);
  } catch (error) {
    return withEnded(busy(ctx.deps, error), ended);
  }
}

export { canSend, fenceOf, holderOf, named, type Tools, takeOverWords, takingOver, whyTaken };
