import type { ManagedRequest } from "@seatd/protocol/managed-pipes";
import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import type { Principal } from "#kernel/principal.ts";
import { ok } from "#kernel/result.ts";
import { formatSeatId, parseSeatId } from "#kernel/seat-id.ts";
import type { Registration } from "./managed.port.ts";
import { allowsNumericControl } from "./managed-numeric.service.ts";
import { type ObserveDeps, type ObserveStore, observe } from "./managed-observation.service.ts";
import { type Context, DENIED, type Reply, refuse } from "./managed-work.service.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

interface LookupContext {
  readonly deps: ObserveDeps & {
    readonly io: Pick<ManagedDeps["io"], "hasJournal" | "exchange" | "history" | "logger">;
  };
  readonly store: ObserveStore & Pick<TaskStore, "earlier">;
}

/* What a managed session's callers may read of it, its earlier episodes included: nothing here changes a launch. */

function identify(deps: ManagedDeps, token: string): Reply {
  const { access, seats } = deps.features;
  const seat = access.identify(token);
  if (seat === undefined) {
    return refuse("unknown live seat token");
  }
  const run = seats.liveRun(seat);
  if (run === undefined) {
    return refuse("unknown live seat token");
  }
  return ok({ seat: seats.nameOf(seat), episode: formatSeatId(run) });
}
function lineage(ctx: Context, id: string): Reply {
  const parsed = parseSeatId(id);
  if (parsed === undefined) {
    return refuse("unknown episode");
  }
  const storedEpisode = ctx.deps.episodes.get(parsed);
  if (storedEpisode === undefined) {
    return refuse("unknown episode");
  }
  const origin = storedEpisode.pipeOrigin ?? storedEpisode.id;
  const latest = ctx.deps.episodes.latestAdoptionOf(origin) ?? storedEpisode;
  const core = { seat: latest.seat, episode: formatSeatId(latest.id), origin: formatSeatId(origin) };
  const row = ctx.store.origin(core.origin);
  if (row === undefined) {
    return ok(core);
  }
  const { launchKey, session, declaration, source, generation, child } = observe(
    ctx.deps,
    ctx.store,
    row,
  ).receipt;
  return ok({
    ...core,
    launchKey,
    session,
    declaration,
    ...(source !== undefined && { source }),
    ...(generation !== undefined && { generation }),
    ...(child !== undefined && { child }),
  });
}
async function lookup(ctx: LookupContext, record: Registration, id: string): Promise<Reply> {
  const { io } = ctx.deps;
  const { status, restore, child } = record.receipt;
  let receipt: ActionReceipt | null = null;
  if (restore !== undefined && child === undefined && !io.hasJournal(record)) {
    // Never registered: it has not begun, or failed before it could be sent anything. The ones before it may have been.
    return found(earlierReceipt(ctx, record, id));
  }
  if (status === "ready" || status === "registered") {
    try {
      receipt = await io.exchange(record, { lookup: { sender: record.seat, id } });
    } catch (error) {
      const observed = observe(ctx.deps, ctx.store, ctx.store.launch(record.request.launchKey) ?? record);
      if (observed.receipt.status === "ready" || observed.receipt.status === "registered") {
        throw error;
      }
      receipt = io.history(observed, id);
    }
  } else {
    receipt = io.history(record, id);
  }
  return found(receipt ?? earlierReceipt(ctx, record, id));
}
function found(receipt: ActionReceipt | null): Reply {
  return ok({ receipt: receipt && { ...receipt } });
}
/** What an earlier episode of the launch recorded of an action. The oldest journals may have been removed for their room. */
function earlierReceipt(
  { store, deps }: LookupContext,
  record: Registration,
  id: string,
): ActionReceipt | null {
  for (const episode of store.earlier(record.request.launchKey)) {
    try {
      const receipt = deps.io.history(episode, id);
      if (receipt !== null) {
        return receipt;
      }
    } catch (error) {
      deps.io.logger.warn("the journal of an earlier managed episode is unavailable", {
        seat: record.seat,
        error,
      });
    }
  }
  return null;
}

function peerAuthority(
  deps: ManagedDeps,
  caller: Principal,
  request: Extract<ManagedRequest, { op: "peerAuthority" }>,
): Reply {
  if (caller.kind !== "host") {
    return DENIED;
  }
  if (request.numeric === true) {
    return ok({ isAllowed: allowsNumericControl(deps) });
  }
  if (deps.allowsPeer(request.pid, request.start)) {
    return ok({ isAllowed: true });
  }
  return ok({
    isAllowed: false,
    realmRefusal: {
      heldRealm: `scoped:pid:${request.pid}`,
      requiredMode: "host",
      target: "control-socket",
      howToGrant: "Run this control operation from the owner's Root Realm outside the scoped child.",
    },
  });
}

export { identify, lineage, lookup, peerAuthority };
