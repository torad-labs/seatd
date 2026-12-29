import type { ManagedTakeover } from "@seatd/protocol/managed-launch-fields";
import type { ManagedLaunch, ManagedRequest } from "@seatd/protocol/managed-pipes";
import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import { type ClientPrincipal, formatPrincipal } from "#kernel/principal.ts";
import { ok } from "#kernel/result.ts";
import type { Launch, Registration } from "./managed.port.ts";
import { RUNNING, retire } from "./managed-launch.service.ts";
import { liveEpisode, observe } from "./managed-observation.service.ts";
import type { Ensure } from "./managed-openings.service.ts";
import { freeSeat, scopeProblem } from "./managed-reservation.service.ts";
import { endRestoring } from "./managed-restore.service.ts";
import type { ManagedUsage } from "./managed-usage.service.ts";
import { type Context, isReady, type Reply, refuse, send } from "./managed-work.service.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

/*
 * A session that a launch holds, for a caller that has neither the holder's key nor its episode in hand
 * (docs/managed-pipes.md, "One owner for a program's own session"). Words for the session go to its holder. A launch
 * that finds it held is told who holds it and both ways through, and may name the holder to end it and take over.
 */

type Send = Extract<ManagedRequest, { op: "send" }>;
/** What opens a launch and follows what it uses, as every managed operation on a launch does. */
interface Tools {
  readonly ensure: Ensure;
  readonly usage: ManagedUsage;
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
/** What a launch on a session one of its caller's launches holds is told: the holder, and both ways through. */
function heldWords(holder: Registration): string {
  const { session, launchKey } = holder.request;
  const message = JSON.stringify({ op: "send", session });
  return `${named(holder)}: send it a message with ${message}, or ${takeOverWords(launchKey)}`;
}
/** What `send` is told of a holder that takes no message: its program is over, or it is not ready for one yet. */
function unreadyWords(holder: Registration): string {
  const { launchKey, status } = holder.receipt;
  if (!RUNNING.has(status)) {
    return `${named(holder)}, which takes no message any more: ${takeOverWords(launchKey)}`;
  }
  const inspect = JSON.stringify({ op: "inspect", launchKey });
  return `${named(holder)}, which takes no message yet: ${inspect} says when it is ready, or ${takeOverWords(launchKey)}`;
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

/**
 * Ends a launch, and resolves once it is released: `retire` is asked again, after growing waits, for as long as it
 * answers that the launch is still retiring.
 */
function released(deps: ManagedDeps, store: TaskStore, holder: Registration): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const { launchKey } = holder.request;
  const retry = deps.io.retrying(async (): Promise<boolean> => {
    try {
      const ended = await retire(deps, store, store.launch(launchKey) ?? holder);
      if (ended.receipt.status === "retiring") {
        return true;
      }
      resolve();
    } catch (error) {
      reject(error);
    }
    return false;
  });
  void retry.run().catch(reject);
  return promise;
}

/**
 * Ends the holder that a new launch names and waits until it is released, so that the launch is reserved and started in
 * the same call. Answers what it ended. Nothing is ended, and nothing answered, for a launch whose key has a record
 * already, that is refused whoever holds its session, or whose session is by now held by another launch or by nobody.
 */
async function takeOver(ctx: Context, request: Launch, tools: Tools): Promise<ManagedTakeover | undefined> {
  const { deps, store, caller } = ctx;
  const holder = holderOf(store, request.session);
  if (
    holder === undefined ||
    store.launch(request.launchKey) !== undefined ||
    scopeProblem(deps, request) !== undefined ||
    !(names(request, holder, caller) && canSeat(ctx, request, holder))
  ) {
    return;
  }
  const { launchKey } = holder.request;
  // Before anything is awaited, so that a holder that comes back is not started again meanwhile.
  endRestoring(store, launchKey, "its session was taken over");
  tools.usage.follow(holder);
  await tools.ensure(store, holder, false);
  const bound = observe(deps, store, store.launch(launchKey) ?? holder);
  const turn = await turnOf(deps, bound);
  await released(deps, store, bound);
  tools.usage.follow(store.launch(launchKey) ?? bound);
  const { episode } = bound.receipt;
  return { launchKey, ...(episode !== undefined && { episode }), turn };
}

/**
 * Runs a managed operation. A launch that names the holder of its session is run once that holder is ended, and its
 * answer alone says what it ended: no receipt keeps that, so neither a later inspect nor the same launch sent again
 * carries it.
 */
async function takingOver(
  ctx: Context,
  request: ManagedRequest,
  options: { readonly tools: Tools; run(): Promise<Reply> },
): Promise<Reply> {
  if (request.op !== "launch" || request.takeOver === undefined) {
    return await options.run();
  }
  const tookOver = await takeOver(ctx, request, options.tools);
  const answer = await options.run();
  if (tookOver === undefined || !answer.ok) {
    return answer;
  }
  return ok({ ...answer.value, tookOver });
}

/**
 * Hands a person's words to the launch that holds a session, as one ordinary input under the caller's id. The caller
 * names neither the holder's key nor its episode: what an action is fenced by is read from the holder as it is now. The
 * answer names the holder, so that its caller can look the input up and inspect the launch.
 */
async function sendToHolder(ctx: Context, request: Send, tools: Tools): Promise<Reply> {
  const { deps, store, caller } = ctx;
  const { session, id, text } = request;
  const holder = holderOf(store, session);
  if (holder === undefined) {
    return refuse(`no launch holds session ${session}: launch it first`);
  }
  if (!isOwn(holder, caller)) {
    return refuse(`session ${session} is held by another owner's launch`);
  }
  const { launchKey } = holder.request;
  tools.usage.follow(holder);
  await tools.ensure(store, holder, false);
  const bound = observe(deps, store, store.launch(launchKey) ?? holder);
  tools.usage.follow(bound);
  const { episode } = bound.receipt;
  if (episode === undefined || !isReady(ctx, bound, episode)) {
    return refuse(unreadyWords(bound));
  }
  const action: PipeAction = {
    id,
    sender: bound.seat,
    source: bound.source,
    ...fenceOf(bound.receipt),
    class: "ordinary",
    kind: "input",
    payload: { text },
  };
  const sent = await send(ctx, bound, { op: "action", launchKey, episode, action });
  if (!sent.ok) {
    return sent;
  }
  return ok({ ...sent.value, launchKey, episode });
}

export { sendToHolder, takingOver, whyTaken };
