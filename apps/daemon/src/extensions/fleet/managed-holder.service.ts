import type { ManagedTakeover } from "@seatd/protocol/managed-launch-fields";
import type { ManagedLaunch, ManagedRequest } from "@seatd/protocol/managed-pipes";
import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import { type ClientPrincipal, formatPrincipal } from "#kernel/principal.ts";
import { err, ok } from "#kernel/result.ts";
import type { ExtensionWaits } from "#server/verb-extension.port.ts";
import type { Launch, Registration } from "./managed.port.ts";
import { busy } from "./managed-dispatch.service.ts";
import { released } from "./managed-holder-end.service.ts";
import { RUNNING } from "./managed-launch.service.ts";
import { liveEpisode, observe } from "./managed-observation.service.ts";
import type { Ensure } from "./managed-openings.service.ts";
import { freeSeat, scopeProblem } from "./managed-reservation.service.ts";
import { endRestoring } from "./managed-restore.service.ts";
import type { ManagedUsage } from "./managed-usage.service.ts";
import { type Context, type Reply, refuse } from "./managed-work.service.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

/*
 * A session that a launch holds, for a launch that finds it held (docs/managed-pipes.md, "One owner for a program's own
 * session"): it is told who holds it and the ways through, and may name the holder to end it and take over. Words for
 * the session go to its holder (`managed-holder-send.service.ts`).
 */

/** What opens a launch and follows what it uses, as every managed operation does, and what its call may wait on. */
interface Tools {
  readonly ensure: Ensure;
  readonly usage: ManagedUsage;
  readonly waits: ExtensionWaits;
}

function isOwn(record: Registration, caller: ClientPrincipal): boolean {
  return formatPrincipal(record.owner) === formatPrincipal(caller);
}
/** The open launch that holds a session, if one does. */
function holderOf(store: Pick<TaskStore, "openLaunches">, session: string): Registration | undefined {
  return store.openLaunches().find((row) => row.request.session === session);
}
/** A holder as its own owner is told of it: its session, its key, and its status as its receipt has it. */
function named(holder: Registration): string {
  const { session, launchKey, status } = holder.receipt;
  return `session ${session} is held by launch ${launchKey} (${status})`;
}
/** The way through that ends the holder: the field a launch sends, written as it is sent. */
function takeOverWords(launchKey: string): string {
  return `launch with "takeOver": ${JSON.stringify(launchKey)} to end it and start this one`;
}
/** Whether `send` reaches a holder, now or once it is ready: its program is starting or runs, or it comes back. */
function canSend(holder: Registration): boolean {
  const { status, restore } = holder.receipt;
  const isBack = restore !== undefined && restore.state !== "ended" && status !== "retiring";
  return RUNNING.has(status) || isBack;
}
/**
 * What a launch on a session one of its caller's launches holds is told: the holder, and the ways through that work
 * for it. A holder that takes no message any more is only to be ended. One that is over, and held only by a cancel of
 * its work that has not finished, is let go by that cancel.
 */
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
/** Who has the seat a launch names, for a launch that its session does not hold up. */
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
/** Whether a launch names `holder` as the launch it takes its session from. Only its owner's own launch is named. */
function names(request: Launch, holder: Registration, caller: ClientPrincipal): boolean {
  return holder.request.launchKey === request.takeOver && isOwn(holder, caller);
}
/** Whether the seat a launch names is its to have once `holder` is gone: the holder's own, or one that nothing has. */
function canSeat({ deps, store }: Context, request: Launch, holder: Registration): boolean {
  if (request.seat === holder.seat) {
    return true;
  }
  const isHeld = store.openLaunches().some((row) => row.seat === request.seat);
  return freeSeat(deps, request.seat) !== undefined && !isHeld;
}
/**
 * Why a launch was given nothing: who has the session or the seat it names, and what its caller can do. The key of a
 * launch is told to its own owner alone. A launch that names the holder it takes over is held up by its seat alone.
 */
function whyTaken(ctx: Context, request: Launch): string {
  const { deps, store, caller } = ctx;
  const { session, seat } = request;
  const open = store.openLaunches();
  const holder = open.find((row) => row.request.session === session);
  if (holder === undefined || (names(request, holder, caller) && !canSeat(ctx, request, holder))) {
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

/** Whether a launch may end `holder` for its session: it names it, its own key is new, and its seat is to be had. */
function mayTake(ctx: Context, request: Launch, holder: Registration | undefined): holder is Registration {
  return (
    holder !== undefined &&
    ctx.store.launch(request.launchKey) === undefined &&
    scopeProblem(ctx.deps, request) === undefined &&
    names(request, holder, ctx.caller) &&
    canSeat(ctx, request, holder)
  );
}
/** What a takeover came to: what it ended, and whether that launch is gone, so that the new one may start. */
interface Taken {
  readonly ended: ManagedTakeover;
  readonly isGone: boolean;
}
/**
 * Ends the holder that a new launch names and waits until it is released, so that the launch is reserved and started in
 * the same call. Nothing is ended, and nothing answered, for a launch whose key has a record already, that is refused
 * whoever holds its session, or whose session is by now held by another launch or by nobody.
 */
async function takeOver(ctx: Context, request: Launch, tools: Tools): Promise<Taken | undefined> {
  const { deps, store } = ctx;
  const first = holderOf(store, request.session);
  if (!mayTake(ctx, request, first)) {
    return;
  }
  const { launchKey } = first.request;
  tools.usage.follow(first);
  await tools.ensure(store, first, false);
  const asked = observe(deps, store, store.launch(launchKey) ?? first);
  let turn = await turnOf(deps, asked);
  // Looked at again after the waits: by now another launch may hold the session, or have the seat.
  const holder = holderOf(store, request.session);
  if (!mayTake(ctx, request, holder)) {
    return;
  }
  const { episode } = holder.receipt;
  if (episode !== asked.receipt.episode) {
    // It came back meanwhile. Nothing was asked of the episode that is ended.
    turn = "unknown";
  }
  // Only now, with nothing awaited before the end: a holder that comes back keeps that until it is ended.
  endRestoring(store, launchKey, "its session was taken over");
  const ending = { deps, store, waits: tools.waits };
  let isGone = false;
  try {
    const last = await released(ending, store.launch(launchKey) ?? holder, false);
    isGone = last.receipt.status !== "retiring";
  } catch (error) {
    deps.io.logger.warn("a session's holder was not ended in full", { seat: holder.seat, error });
  }
  tools.usage.follow(store.launch(launchKey) ?? holder);
  return { ended: { launchKey, ...(episode !== undefined && { episode }), turn }, isGone };
}

/** The episode a launch ended and whether a reply ran in it, as a refusal says them. */
function about({ episode, turn }: ManagedTakeover): string {
  if (episode === undefined) {
    return `(reply ${turn})`;
  }
  return `(episode ${episode}, reply ${turn})`;
}
/** The answer to a launch that ended a holder, which says so: in `tookOver`, or at the end of a refusal's reason. */
function withEnded(answer: Reply, ended: ManagedTakeover): Reply {
  if (answer.ok) {
    return ok({ ...answer.value, tookOver: ended });
  }
  const reason = `${answer.error.reason}; launch ${ended.launchKey} was ended first ${about(ended)}`;
  return err({ ...answer.error, reason });
}
/**
 * Runs a managed operation. A launch that names the holder of its session is run once that holder is gone, and its
 * answer alone says what it ended: no receipt keeps that, so neither a later inspect nor the same launch sent again
 * carries it. A holder that is not gone when the call ends is left to end, and the same launch finishes it.
 */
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

export { canSend, fenceOf, holderOf, isOwn, named, type Tools, takeOverWords, takingOver, whyTaken };
