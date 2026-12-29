import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import type { SpawnRequest } from "#features/seats/seat.types.ts";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { NO_LABELS } from "#kernel/label-map.ts";
import { type ClientPrincipal, formatPrincipal } from "#kernel/principal.ts";
import { parseSeatGroup, type SeatGroup } from "#kernel/seat-group.ts";
import { parseSeatId } from "#kernel/seat-id.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import type { Launch, Registration } from "./managed.port.ts";
import { ARMED } from "./managed-restore.policy.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

const DIRECTORY_BYTES = 8;
/** A new place for an episode's journal. */
function launchDirectory(deps: ManagedDeps): string {
  return `${deps.io.root}/m-${deps.io.ids.token(DIRECTORY_BYTES)}`;
}
function reserveLaunch(
  store: TaskStore,
  request: Launch,
  options: { owner: ClientPrincipal; deps: ManagedDeps },
): Registration | undefined {
  const { owner, deps } = options;
  const { session, launchKey, template, group } = request;
  const seat = parseSeatName(request.seat);
  if (!seat.ok || parseSeatId(request.seat) !== undefined || deps.features.seats.isAlive(seat.value)) {
    return;
  }
  const open = store.openLaunches();
  if (open.some((row) => row.seat === request.seat || row.request.session === session)) {
    return;
  }
  const source = deps.io.ids.uuid();
  const directory = launchDirectory(deps);
  let { cwd } = template;
  if (template.workspace === "isolated") {
    cwd = `${cwd}/seatd-${source}`;
  }
  const receipt: ManagedLaunch = {
    launchKey,
    session,
    seat: request.seat,
    ...(group !== undefined && { group }),
    source,
    directory,
    cwd,
    declaration: template.id,
    status: "reserved",
    ...(request.scoped === true && { scoped: true }),
    ...(request.restore === true && { restore: ARMED }),
  };
  const record = { request, owner, seat: seat.value, source, receipt };
  store.saveLaunch(record);
  return record;
}
/**
 * Why `reserveLaunch` gave a launch nothing: who has the session or the seat it names, and what its caller can do.
 * The key of a launch is told to its own owner alone.
 */
function whyTaken(open: readonly Registration[], request: Launch, caller: ClientPrincipal): string {
  const { session, seat } = request;
  const holder = open.find((row) => row.request.session === session) ?? open.find((row) => row.seat === seat);
  if (holder === undefined) {
    return `seat ${seat} is running already, or is no name a managed seat can take: name another seat`;
  }
  let held = `seat ${seat}`;
  if (holder.request.session === session) {
    held = `session ${session}`;
  }
  if (formatPrincipal(holder.owner) !== formatPrincipal(caller)) {
    return `${held} is held by another owner's launch`;
  }
  return `${held} is held by launch ${holder.request.launchKey}: inspect that launch, send to it, or retire it first`;
}
function sameLaunch(left: Launch, right: Launch): boolean {
  const a = left.template;
  const b = right.template;
  return (
    left.seat === right.seat &&
    left.session === right.session &&
    left.launchKey === right.launchKey &&
    left.group === right.group &&
    left.restore === right.restore &&
    left.scoped === right.scoped &&
    JSON.stringify(left.realmPolicy) === JSON.stringify(right.realmPolicy) &&
    a.id === b.id &&
    a.cwd === b.cwd &&
    a.workspace === b.workspace &&
    a.adapter === b.adapter &&
    JSON.stringify(a.argv) === JSON.stringify(b.argv)
  );
}
function managedRecord(store: TaskStore, key: string, caller: ClientPrincipal): Registration | undefined {
  const record = store.launch(key);
  if (record !== undefined && formatPrincipal(record.owner) === formatPrincipal(caller)) {
    return record;
  }
}

/** The group a launch was reserved with, which its request was refused for when it was not one. */
function groupOf({ group }: Launch): SeatGroup | undefined {
  if (group === undefined) {
    return;
  }
  const parsed = parseSeatGroup(group);
  if (!parsed.ok) {
    throw new Error("invalid managed request");
  }
  return parsed.value;
}

function spawnRequest(record: Registration, deps: ManagedDeps): SpawnRequest {
  const cwd = parseAbsolutePath(record.receipt.cwd);
  const [provider, ...extraArgs] = record.request.template.argv;
  if (!cwd.ok || provider === undefined) {
    throw new Error("invalid managed request");
  }
  return {
    seat: record.seat,
    requester: record.owner,
    provider,
    workDir: cwd.value,
    extraArgs,
    env: deps.io.env,
    model: undefined,
    labels: NO_LABELS,
    episodeLabel: undefined,
    kind: "worker",
    isEphemeral: true,
    group: groupOf(record.request),
  };
}

export { launchDirectory, managedRecord, reserveLaunch, sameLaunch, spawnRequest, whyTaken };
