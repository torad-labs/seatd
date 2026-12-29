import type { ManagedRequest } from "@seatd/protocol/managed-pipes";
import type { ActionReceipt, PipeAction } from "@seatd/protocol/pipe-actions.types";
import { ok } from "#kernel/result.ts";
import type { Registration } from "./managed.port.ts";
import { canSend, fenceOf, holderOf, named, type Tools, takeOverWords } from "./managed-holder.service.ts";
import { observe } from "./managed-observation.service.ts";
import { isOwn } from "./managed-reservation.service.ts";
import { type Context, isReady, type Reply, refuse, send, workId } from "./managed-work.service.ts";

type Send = Extract<ManagedRequest, { op: "send" }>;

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
function workWords(holder: Registration, work: string): string {
  const way = '{"op":"action"} with the work\'s task and workId';
  return `${named(holder)}, which is doing work ${work}: its input goes with that work, as ${way}; send works once the work is over`;
}

async function looked(ctx: Context, tools: Tools, holder: Registration): Promise<Registration> {
  const { deps, store } = ctx;
  const { launchKey } = holder.request;
  const current = store.launch(launchKey) ?? holder;
  tools.usage.follow(current);
  await tools.ensure(store, current, false);
  const bound = observe(deps, store, store.launch(launchKey) ?? holder);
  tools.usage.follow(bound);
  return bound;
}
function isDecided(ctx: Context, bound: Registration): boolean {
  const { episode } = bound.receipt;
  return (episode !== undefined && isReady(ctx, bound, episode)) || !canSend(bound);
}
/** Readiness lives in a launcher file, not a seat event. Retry only while the call is open. */
async function readied(ctx: Context, tools: Tools, holder: Registration): Promise<Registration> {
  const first = await looked(ctx, tools, holder);
  if (isDecided(ctx, first)) {
    return first;
  }
  const { promise, resolve, reject } = Promise.withResolvers<Registration | undefined>();
  let looks = 0;
  const retry = ctx.deps.io.retrying(async (): Promise<boolean> => {
    looks += 1;
    // The retry runs once synchronously, before its first delay.
    if (looks === 1) {
      return true;
    }
    try {
      const seen = await looked(ctx, tools, holder);
      if (!isDecided(ctx, seen)) {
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
  void tools.waits.ended().then(stop, reject);
  void retry.run().catch(reject);
  if (looks === 0) {
    stop();
  }
  return (await promise) ?? ctx.store.launch(holder.request.launchKey) ?? first;
}

interface Went {
  readonly launchKey: string;
  readonly episode: string;
}
function answered(receipt: ActionReceipt, went: Went): Reply {
  if (receipt.outcome === "refused") {
    const why = [receipt.reason, receipt.detail].filter((part) => part !== undefined).join(": ");
    return refuse(`launch ${went.launchKey} refused message ${receipt.id}: ${why}`);
  }
  return ok({ receipt: { ...receipt }, ...went });
}

/** Resolve the launch and episode from the session. A recorded id wins even if the holder now has other work. */
async function sendToHolder(ctx: Context, request: Send, tools: Tools): Promise<Reply> {
  const { deps, store, caller } = ctx;
  const { session, id, text } = request;
  if (id.startsWith("daemon:")) {
    return refuse('an id that begins "daemon:" is one of seatd\'s own: send the message under another id');
  }
  const holder = holderOf(store.openLaunches(), session);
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
  return answered(sent.value.receipt, went);
}

export { sendToHolder };
