import type { FleetRequest, FleetTask } from "@seatd/protocol/fleet";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import {
  MANAGED_CAPABILITY,
  MANAGED_UNKNOWN_LAUNCH,
  type ManagedRequest,
  parseManagedRequest,
} from "@seatd/protocol/managed-pipes";
import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import type { ManagedMessage } from "#features/messaging/messaging-verbs.handler.ts";
import type { ClientPrincipal, Principal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { parseSeatGroup } from "#kernel/seat-group.ts";
import { formatSeatId, parseSeatId } from "#kernel/seat-id.ts";
import type { ExtensionCall, VerbExtension } from "#server/verb-extension.port.ts";
import { isManager } from "./fleet-access.policy.ts";
import type { Registration } from "./managed.port.ts";
import { assign, bundle } from "./managed-bundle.service.ts";
import { fleetReceipt } from "./managed-delivery.service.ts";
import { busy, intercept, message } from "./managed-dispatch.service.ts";
import { current, retire, start } from "./managed-launch.service.ts";
import { observe } from "./managed-observation.service.ts";
import { managedRecord, reserveLaunch, sameLaunch } from "./managed-reservation.service.ts";
import { terminalTurn } from "./managed-terminal.service.ts";
import { createManagedUsage, type ManagedUsage } from "./managed-usage.service.ts";
import { type Context, DENIED, finish, type Reply, refuse, send, workId } from "./managed-work.service.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

type Target = Extract<ManagedRequest, { launchKey: string }>;
type Fence = Extract<ManagedRequest, { op: "assign" | "action" | "retire" }>;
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
async function target(ctx: Context, record: Registration, request: Fence): Promise<Reply> {
  if (request.episode !== record.receipt.episode) {
    return refuse("stale managed episode");
  }
  switch (request.op) {
    case "retire":
      return ok((await retire(ctx.deps, ctx.store, record)).receipt);
    case "assign":
      return assign(ctx, record, request);
    case "action":
      return await send(ctx, record, request);
    default:
      throw new Error("unknown managed operation");
  }
}
async function lookup(ctx: Context, record: Registration, id: string): Promise<Reply> {
  const { io } = ctx.deps;
  const { status } = record.receipt;
  let receipt: ActionReceipt | null;
  if (status === "ready" || status === "registered") {
    receipt = await io.exchange(record, { lookup: { sender: record.seat, id } });
  } else {
    receipt = io.history(record, id);
  }
  if (receipt === null) {
    return ok({ receipt: null });
  }
  return ok({ receipt: { ...receipt } });
}

function context(deps: ManagedDeps, caller: ClientPrincipal): Context {
  const store = deps.store(true);
  if (store === undefined) {
    throw new Error("fleet store unavailable");
  }
  return { deps, store, caller };
}
type Ensure = (store: TaskStore, record: Registration, isNew: boolean) => Promise<Registration>;
function openings(deps: ManagedDeps): Ensure {
  // Deduplicate launch and adoption only. A prompt answer or cancellation must be able to pass input.
  const opening = new Map<string, Promise<Registration>>();
  function ensure(store: TaskStore, record: Registration, isNew: boolean): Promise<Registration> {
    const key = record.request.launchKey;
    const prior = opening.get(key);
    if (prior !== undefined) {
      return prior;
    }
    let open = current;
    if (isNew) {
      open = start;
    }
    const pending = open(deps, store, record);
    const done = pending.finally(() => {
      opening.delete(key);
    });
    opening.set(key, done);
    return done;
  }
  return ensure;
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

async function operate(ctx: Context, request: Target, ensure: Ensure): Promise<Reply> {
  const { deps, store, caller } = ctx;
  let record = managedRecord(store, request.launchKey, caller);
  let isNew = false;
  if (record === undefined) {
    if (request.op !== "launch" || store.launch(request.launchKey) !== undefined) {
      return missingLaunch(ctx, request);
    }
    record = reserveLaunch(store, request, { owner: caller, deps });
    if (record === undefined) {
      return refuse("managed seat or session unavailable");
    }
    isNew = true;
  } else if (request.op === "launch" && !sameLaunch(record.request, request)) {
    return refuse("launch key conflict");
  }
  await ensure(store, record, isNew);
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
async function metered(
  ctx: Context,
  request: Target,
  tools: { ensure: Ensure; usage: ManagedUsage },
): Promise<Reply> {
  const { usage, ensure } = tools;
  const previous = managedRecord(ctx.store, request.launchKey, ctx.caller);
  if (previous !== undefined && request.op !== "inspect") {
    usage.follow(previous);
  }
  const result = await operate(ctx, request, ensure);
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
function createManaged(deps: ManagedDeps): ManagedService {
  const ensure = openings(deps);
  const usage = createManagedUsage(deps);
  async function run(caller: Principal, request: ManagedRequest): Promise<Reply> {
    try {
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
        default:
          return await metered(ctx, request, { ensure, usage });
      }
    } catch (error) {
      return busy(deps, error);
    }
  }
  const extension: VerbExtension = {
    shutdown: usage.close,
    capabilities: [...new Set(Object.values(MANAGED_CAPABILITY))],
    verbs: new Map([
      [
        "managedPipe",
        {
          access: { callers: "everyone", attach: "never" },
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
            return ok({ wait: (caller: Principal) => run(caller, parsed.value) });
          },
        },
      ],
    ]),
  };
  return {
    extension,
    usage,
    recover: () => recover(deps, ensure, usage),
    receipt: (task: FleetTask) => fleetReceipt(deps, task),
    intercept: (request: FleetRequest, caller: Principal) => intercept(deps, request, caller),
    message: (input: ManagedMessage) => message(deps, input),
  };
}
interface ManagedService {
  readonly usage: ManagedUsage;
  readonly extension: VerbExtension;
  recover(): Promise<void>;
  receipt(task: FleetTask): FleetTask | undefined;
  intercept(request: FleetRequest, caller: Principal): Promise<Reply> | undefined;
  message(input: ManagedMessage): Promise<Reply> | undefined;
}

export { createManaged, type ManagedService };
