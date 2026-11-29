import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { GroupSetArguments, GroupStatusArguments } from "@seatd/protocol/verb-group";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { Result } from "#kernel/result.ts";
import { CAP_NAMES } from "#kernel/seat-caps.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { HeldCaps } from "./group-containment.port.ts";
import type { GroupSeatView, GroupsFailure, GroupsService } from "./groups.service.ts";

/** What the group verbs take from the root: the groups service. */
interface GroupVerbPorts {
  readonly groups: GroupsService;
}

/** A malformed name or cap is the caller's to fix; a ceiling or the host's refusal is the daemon's answer to it. */
function failureOf(failure: GroupsFailure): WireFailure {
  if (failure.kind === "malformed") {
    return { code: "MALFORMED", reason: failure.reason };
  }
  return { code: "BACKEND_DENIED", reason: failure.reason };
}

/** Every cap in its unit, null where the group holds none: on the wire a cap left unset is there, as null. */
function capsJson(caps: HeldCaps): JsonObject {
  return Object.fromEntries(CAP_NAMES.map((name) => [name, caps[name] ?? null]));
}

function seatJson(view: GroupSeatView): JsonObject {
  if (view.seat === undefined) {
    return { group: view.group, scope: view.scope };
  }
  return { seat: view.seat, group: view.group, scope: view.scope };
}

function replyOf<Value>(result: Result<Value, GroupsFailure>, json: (value: Value) => JsonObject): VerbReply {
  if (!result.ok) {
    return { kind: "refused", failure: failureOf(result.error) };
  }
  return { kind: "reply", result: json(result.value) };
}

async function runGroupSet(
  context: VerbContext<GroupVerbPorts>,
  args: GroupSetArguments,
): Promise<VerbReply> {
  const set = await context.features.groups.set(args.group, args.caps);
  return replyOf(set, (view) => ({ group: view.group, slice: view.hostName, caps: capsJson(view.caps) }));
}

async function runGroupStatus(
  context: VerbContext<GroupVerbPorts>,
  args: GroupStatusArguments,
): Promise<VerbReply> {
  const status = await context.features.groups.status(args.group);
  return replyOf(status, (view) => ({
    group: view.group,
    slice: view.hostName,
    isActive: view.isActive,
    memoryBytes: view.memoryBytes,
    cpuUsec: view.cpuUsec,
    cpuUserUsec: view.cpuUserUsec,
    cpuSystemUsec: view.cpuSystemUsec,
    tasks: view.tasks,
    caps: capsJson(view.caps),
    seats: view.seats.map(seatJson),
  }));
}

export interface GroupsVerbs {
  readonly groupSet: VerbHandler<GroupSetArguments, VerbReply>;
  readonly groupStatus: VerbHandler<GroupStatusArguments, VerbReply>;
}

/** `groupSet` and `groupStatus` (28-seat-groups.md). Neither names a seat, and neither starts one. */
export function groupsVerbs(features: GroupVerbPorts): GroupsVerbs {
  return {
    groupSet: handlerOf(features, { run: runGroupSet }),
    groupStatus: handlerOf(features, { run: runGroupStatus }),
  };
}
