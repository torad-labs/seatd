import { isActionReceipt } from "@seatd/protocol/action-receipt";
import type { ManagedRequest } from "@seatd/protocol/managed-pipes";
import type { ActionReceipt, PipeAction } from "@seatd/protocol/pipe-actions.types";
import { ok } from "#kernel/result.ts";
import type { ExtensionWaits } from "#server/verb-extension.port.ts";
import type { Registration } from "./managed.port.ts";
import {
  canSend,
  fenceOf,
  holderOf,
  isOwn,
  named,
  type Tools,
  takeOverWords,
} from "./managed-holder.service.ts";
import { observe } from "./managed-observation.service.ts";
import { type Context, isReady, type Reply, refuse, send, workId } from "./managed-work.service.ts";
import type { ManagedDeps } from "./task-store.port.ts";

/*
 * Words for a session, for a caller that has neither its holder's key nor its episode in hand (docs/managed-pipes.md,
 * "One owner for a program's own session"): they go to the launch that holds the session, once it takes a message.
 */

type Send = Extract<ManagedRequest, { op: "send" }>;

/** What `send` is told of a holder that took no message: it never will, a cancel is under way, or it is not ready. */
function unreadyWords(holder: Registration): string {
  const { launchKey } = holder.receipt;
  const { cancelling } = holder;
  const takeOver = takeOverWords(launchKey);
  if (!canSend(holder)) {
    return `${named(holder)}, which takes no message any more: ${takeOver}`;
  }
  if (cancelling !== undefined) {
    return `${named(holder)}, which is cancelling its work ${cancelling}: send works once that is done, or ${takeOver}`;
  }
  const inspect = JSON.stringify({ op: "inspect", launchKey });
  return `${named(holder)}, which is not ready for a message yet: ${inspect} says when it is, and send works then, or ${takeOver}`;
}
/** What `send` is told of a holder that is doing assigned work: input for it belongs to that work. */
function workWords(holder: Registration, work: string): string {
  const way = '{"op":"action"} with the work\'s task and workId';
  return `${named(holder)}, which is doing work ${work}: its input goes with that work, as ${way}; send works once the work is over`;
}

/** The holder as it is now: opened if it is to be, and its launcher's own record of it read. */
async function looked(ctx: Context, tools: Tools, holder: Registration): Promise<Registration> {
  const { deps, store } = ctx;
  const { launchKey } = holder.request;
  tools.usage.follow(store.launch(launchKey) ?? holder);
  await tools.ensure(store, store.launch(launchKey) ?? holder, false);
  const bound = observe(deps, store, store.launch(launchKey) ?? holder);
  tools.usage.follow(bound);
  return bound;
}
/** Whether nothing more is to be waited for: the holder takes a message now, or never will. */
function isDecided(ctx: Context, bound: Registration): boolean {
  const { episode } = bound.receipt;
  return (episode !== undefined && isReady(ctx, bound, episode)) || !canSend(bound);
}
/**
 * Looks again after growing waits, for as long as the call goes on, until `look` gives something. Gives nothing once the
 * call has ended, and at once where the daemon is not serving, since nothing is looked at again there. A launcher says
 * that it is ready in a file of its own, which no seat's record shows, so there is no change of a seat to wait on.
 */
function lookedAgain<Seen>(
  { deps, waits }: { readonly deps: ManagedDeps; readonly waits: ExtensionWaits },
  look: () => Promise<Seen | undefined>,
): Promise<Seen | undefined> {
  const { promise, resolve, reject } = Promise.withResolvers<Seen | undefined>();
  let looks = 0;
  const retry = deps.io.retrying(async (): Promise<boolean> => {
    looks += 1;
    // Its caller has just looked: the first look of these comes after a wait.
    if (looks === 1) {
      return true;
    }
    try {
      const seen = await look();
      if (seen === undefined) {
        return true;
      }
      resolve(seen);
    } catch (error) {
      reject(error);
    }
    return false;
  });
  const stop = (): void => {
    retry.stop();
    resolve(undefined);
  };
  void waits.ended().then(stop, reject);
  void retry.run().catch(reject);
  if (looks === 0) {
    stop();
  }
  return promise;
}
/**
 * The holder once it takes a message or never will: one that is starting, cancelling or to come back is looked at again
 * inside the call. Once the call has ended, the holder as it was last.
 */
async function readied(ctx: Context, tools: Tools, holder: Registration): Promise<Registration> {
  const first = await looked(ctx, tools, holder);
  if (isDecided(ctx, first)) {
    return first;
  }
  const look = async (): Promise<Registration | undefined> => {
    const seen = await looked(ctx, tools, holder);
    if (isDecided(ctx, seen)) {
      return seen;
    }
  };
  const later = await lookedAgain({ deps: ctx.deps, waits: tools.waits }, look);
  return later ?? ctx.store.launch(holder.request.launchKey) ?? first;
}

/** The launch a message went to, and the episode of it. */
interface Went {
  readonly launchKey: string;
  readonly episode: string;
}
/** A message's receipt as its sender is given it: with where it went, or as a refusal in the launcher's words. */
function answered(receipt: ActionReceipt, went: Went): Reply {
  if (receipt.outcome === "refused") {
    const why = [receipt.reason, receipt.detail].filter((part) => part !== undefined).join(": ");
    return refuse(`launch ${went.launchKey} refused message ${receipt.id}: ${why}`);
  }
  return ok({ receipt: { ...receipt }, ...went });
}

/**
 * Hands a person's words to the launch that holds a session, as one ordinary input under the caller's id. The caller
 * names neither the holder's key nor its episode: what an action is fenced by is read from the holder as it is now. An
 * id the holder's launcher has a receipt for is answered with that receipt and sent nothing, whatever the launcher's
 * program is by now. The answer names the holder, so that its caller can look the input up and inspect the launch.
 */
async function sendToHolder(ctx: Context, request: Send, tools: Tools): Promise<Reply> {
  const { deps, store, caller } = ctx;
  const { session, id, text } = request;
  if (id.startsWith("daemon:")) {
    return refuse('an id that begins "daemon:" is one of seatd\'s own: send the message under another id');
  }
  const holder = holderOf(store, session);
  if (holder === undefined) {
    return refuse(`no launch holds session ${session}: launch it first`);
  }
  if (!isOwn(holder, caller)) {
    return refuse(`session ${session} is held by another owner's launch`);
  }
  const bound = await readied(ctx, tools, holder);
  const { launchKey, episode } = bound.receipt;
  if (episode === undefined || !isReady(ctx, bound, episode)) {
    return refuse(unreadyWords(bound));
  }
  const went = { launchKey, episode };
  const recorded = await deps.io.exchange(bound, { lookup: { sender: bound.seat, id } });
  if (recorded !== null) {
    return answered(recorded, went);
  }
  const work = store.active(episode);
  if (work !== undefined) {
    return refuse(workWords(bound, workId(work)));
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
  const sent = await send(ctx, bound, { op: "action", ...went, action });
  if (!sent.ok) {
    return sent;
  }
  const { receipt } = sent.value;
  if (!isActionReceipt(receipt)) {
    return refuse("missing managed receipt");
  }
  return answered(receipt, went);
}

export { sendToHolder };
