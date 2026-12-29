import type { FleetRequest, FleetTask } from "@seatd/protocol/fleet";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import {
  MANAGED_UNKNOWN_LAUNCH,
  MANAGED_VERB_CAPABILITIES,
  type ManagedRequest,
  parseManagedRequest,
} from "@seatd/protocol/managed-pipes";
import type { ManagedMessage } from "#features/messaging/messaging-verbs.handler.ts";
import type { ClientPrincipal, Principal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { parseSeatGroup } from "#kernel/seat-group.ts";
import type {
  ExtensionCall,
  ExtensionVerb,
  ExtensionWaits,
  VerbExtension,
} from "#server/verb-extension.port.ts";
import { isManager, MANAGED_VERB_ACCESS } from "./fleet-access.policy.ts";
import type { Registration } from "./managed.port.ts";
import { assign, bundle } from "./managed-bundle.service.ts";
import { fleetReceipt } from "./managed-delivery.service.ts";
import { busy, intercept, message } from "./managed-dispatch.service.ts";
import { type Tools, takingOver, whyTaken } from "./managed-holder.service.ts";
import { sendToHolder } from "./managed-holder-send.service.ts";
import { retire } from "./managed-launch.service.ts";
import { isRunning } from "./managed-loss.service.ts";
import { observe } from "./managed-observation.service.ts";
import { type Ensure, openings } from "./managed-openings.service.ts";
import { identify, lineage, lookup, peerAuthority } from "./managed-queries.service.ts";
import { managedRecord, reserveLaunch, sameLaunch, scopeProblem } from "./managed-reservation.service.ts";
import { progressed } from "./managed-restore.policy.ts";
import { endRestoring, withRestore } from "./managed-restore.service.ts";
import { endStopped, type SeatStop } from "./managed-stops.service.ts";
import { terminalTurn } from "./managed-terminal.service.ts";
import { createManagedUsage, type ManagedUsage } from "./managed-usage.service.ts";
import {
  byEpisode,
  type Context,
  DENIED,
  finish,
  type Reply,
  refuse,
  send,
  workId,
} from "./managed-work.service.ts";
import type { ManagedDeps } from "./task-store.port.ts";

type Target = Extract<ManagedRequest, { launchKey: string }>;
type Fence = Extract<ManagedRequest, { op: "assign" | "action" | "retire" | "progress" }>;
/** Whether a caller may mean the launch by this episode: one of its own, for a launch that comes back and may just have. */
function namesLaunch(ctx: Context, { launchKey, episode }: Fence): boolean {
  const record = ctx.store.launch(launchKey);
  return (
    record?.receipt.restore !== undefined &&
    (record.receipt.episode === episode || byEpisode(ctx, episode)?.request.launchKey === launchKey)
  );
}
function progress({ store, deps }: Context, record: Registration): Reply {
  const { restore } = record.receipt;
  if (restore === undefined) {
    return refuse("managed launch does not come back");
  }
  if (restore.state === "ended") {
    return refuse("managed launch has ended");
  }
  if (restore.state !== "armed" || !isRunning(deps, record)) {
    // Taken from a program that fails each time, it would never let the count reach the limit.
    return refuse("managed episode is over");
  }
  return ok(withRestore(store, record, progressed(restore)).receipt);
}
async function target(ctx: Context, record: Registration, request: Fence): Promise<Reply> {
  const isMeant = request.op === "retire" && namesLaunch(ctx, request);
  if (request.episode !== record.receipt.episode && !isMeant) {
    return refuse("stale managed episode");
  }
  switch (request.op) {
    case "retire":
      return ok((await retire(ctx.deps, ctx.store, record)).receipt);
    case "progress":
      return progress(ctx, record);
    case "assign":
      return assign(ctx, record, request);
    case "action":
      return await send(ctx, record, request);
    default:
      throw new Error("unknown managed operation");
  }
}

function context(deps: ManagedDeps, caller: ClientPrincipal): Context {
  const store = deps.store(true);
  if (store === undefined) {
    throw new Error("fleet store unavailable");
  }
  return { deps, store, caller };
}
function missingLaunch(ctx: Context, request: Target): Reply {
  if (
    request.op === "inspect" &&
    ctx.caller.kind === "host" &&
    ctx.store.launch(request.launchKey) === undefined
  ) {
    return refuse(MANAGED_UNKNOWN_LAUNCH);
  }
  return DENIED;
}

function reserve(ctx: Context, request: Target): Registration | Reply {
  const { store, caller, deps } = ctx;
  if (request.op !== "launch" || store.launch(request.launchKey) !== undefined) {
    return missingLaunch(ctx, request);
  }
  const problem = scopeProblem(deps, request);
  if (problem !== undefined) {
    return refuse(problem);
  }
  // `takeOver` belongs to this call alone: the launch is frozen without it.
  const { takeOver: _holder, ...frozen } = request;
  const record = reserveLaunch(store, frozen, { owner: caller, deps });
  if (record === undefined) {
    return refuse(whyTaken(ctx, request));
  }
  return record;
}

async function operate(ctx: Context, request: Target, ensure: Ensure): Promise<Reply> {
  const { deps, store, caller } = ctx;
  let record = managedRecord(store, request.launchKey, caller);
  let isNew = false;
  if (record === undefined) {
    const reserved = reserve(ctx, request);
    if ("ok" in reserved) {
      return reserved;
    }
    record = reserved;
    isNew = true;
  } else if (request.op === "launch" && !sameLaunch(record.request, request)) {
    return refuse("launch key conflict");
  }
  if (request.op === "retire" && namesLaunch(ctx, request)) {
    // Before anything is awaited, so that no start under way or due goes past it.
    endRestoring(store, request.launchKey, "it was retired");
  }
  await ensure(store, store.launch(request.launchKey) ?? record, isNew, request.op === "launch");
  const bound = observe(deps, store, store.launch(request.launchKey) ?? record);
  if (request.op === "launch" || request.op === "inspect") {
    return ok(bound.receipt);
  }
  if (request.op === "lookup") {
    return await lookup(ctx, bound, request.id);
  }
  return await target(ctx, bound, request);
}
async function recover(deps: ManagedDeps, ensure: Ensure, usage: ManagedUsage): Promise<void> {
  const store = deps.store(false);
  if (store === undefined) {
    return;
  }
  await Promise.all(
    store.openLaunches().map(async (row: Registration) => {
      try {
        const record = await ensure(store, row, false);
        usage.follow(record);
        const { episode } = record.receipt;
        if (record.cancelling !== undefined && episode !== undefined) {
          const task = store.active(episode);
          if (task !== undefined && workId(task) === record.cancelling) {
            await finish(
              { deps, store, caller: record.owner },
              { op: "cancel", episode, id: task.id, attempt: task.attempt },
            );
          }
        }
      } catch (error) {
        busy(deps, error);
      }
    }),
  );
}
async function metered(ctx: Context, request: Target, tools: Tools): Promise<Reply> {
  const { usage, ensure } = tools;
  const previous = managedRecord(ctx.store, request.launchKey, ctx.caller);
  if (previous !== undefined && request.op !== "inspect") {
    usage.follow(previous);
  }
  const result = await takingOver(ctx, request, { tools, run: () => operate(ctx, request, ensure) });
  const bound = managedRecord(ctx.store, request.launchKey, ctx.caller);
  if (bound !== undefined) {
    usage.follow(bound);
  }
  return result;
}
/** Why a launch's group is not one, said before anything is reserved for the launch. */
function groupProblem(request: ManagedRequest): string | undefined {
  if (request.op !== "launch" || request.group === undefined) {
    return;
  }
  const group = parseSeatGroup(request.group);
  if (!group.ok) {
    return group.error;
  }
}
/** One managed operation, with what its call may wait on. */
type Run = (caller: Principal, request: ManagedRequest, waits: ExtensionWaits) => Promise<Reply>;
function managedVerb(run: Run): ExtensionVerb {
  return {
    access: MANAGED_VERB_ACCESS,
    requiresOwner: (args: JsonObject | undefined): boolean =>
      args?.op === "launch" && args.realmPolicy !== undefined,
    targetOf: () => undefined,
    parse(args: JsonObject | undefined): Result<ExtensionCall, string> {
      const parsed = parseManagedRequest(args);
      if (!parsed.ok) {
        return err(parsed.error.reason);
      }
      const problem = groupProblem(parsed.value);
      if (problem !== undefined) {
        return err(problem);
      }
      return ok({ wait: (caller: Principal, waits: ExtensionWaits) => run(caller, parsed.value, waits) });
    },
  };
}

function createManaged(deps: ManagedDeps): ManagedService {
  const { ensure, restore, close } = openings(deps);
  const usage = createManagedUsage(deps);
  async function run(caller: Principal, request: ManagedRequest, waits: ExtensionWaits): Promise<Reply> {
    try {
      if (request.op === "peerAuthority") {
        return peerAuthority(deps, caller, request);
      }
      if (request.op === "identifyEpisode") {
        return identify(deps, request.token);
      }
      if (request.op === "terminalTurn") {
        return ok(terminalTurn(deps, request.messageId));
      }
      if (!isManager(caller)) {
        return DENIED;
      }
      const ctx = context(deps, caller);
      switch (request.op) {
        case "lineage":
          return lineage(ctx, request.episode);
        case "reserve":
        case "release":
          return bundle(ctx, request);
        case "cancel":
        case "report":
        case "archive":
          usage.read(request);
          return await finish(ctx, request);
        case "send":
          return await sendToHolder(ctx, request, { ensure, usage, waits });
        default:
          return await metered(ctx, request, { ensure, usage, waits });
      }
    } catch (error) {
      return busy(deps, error);
    }
  }
  const extension: VerbExtension = {
    shutdown(): void {
      close();
      usage.close();
    },
    capabilities: MANAGED_VERB_CAPABILITIES,
    verbs: new Map([["managedPipe", managedVerb(run)]]),
  };
  return {
    extension,
    usage,
    async recover(): Promise<void> {
      await recover(deps, ensure, usage);
      // Not awaited: the wait for what is left of one session holds up no other seat.
      restore();
    },
    receipt: (task: FleetTask) => fleetReceipt(deps, task),
    intercept: (request: FleetRequest, caller: Principal) => intercept(deps, request, caller),
    message: (input: ManagedMessage) => message(deps, input),
    stopped: (stop: SeatStop) => endStopped(deps, stop),
  };
}
interface ManagedService {
  readonly usage: ManagedUsage;
  readonly extension: VerbExtension;
  recover(): Promise<void>;
  receipt(task: FleetTask): FleetTask | undefined;
  intercept(request: FleetRequest, caller: Principal): Promise<Reply> | undefined;
  message(input: ManagedMessage): Promise<Reply> | undefined;
  /** Somebody is stopping this seat, whether or not anything runs in it now. */
  stopped(stop: SeatStop): void;
}

export { createManaged, type ManagedService };
