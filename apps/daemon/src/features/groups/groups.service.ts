import { err, ok, type Result } from "#kernel/result.ts";
import { type CapCeilings, capAboveCeiling, parseCaps } from "#kernel/seat-caps.ts";
import { parseSeatGroup, type SeatGroup } from "#kernel/seat-group.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { GroupContainment, GroupReading, HeldCaps } from "./group-containment.port.ts";

/*
 * Seat groups (28-seat-groups.md): a caller names a group, sets caps on the containment its seats run in, and reads
 * what it uses and which seats are in it. A name is checked before the host is asked anything, and every cap asked
 * is checked against its ceiling before any is set, so a refused call changes nothing.
 */

type GroupsFailure =
  /** The group's name, or a cap, is not one. */
  | { readonly kind: "malformed"; readonly reason: string }
  /** A cap is above the most this daemon lets a caller set it to; the reason names the setting that raises it. */
  | { readonly kind: "capAboveCeiling"; readonly reason: string }
  /** The host could not do it, for the reason it gave. */
  | { readonly kind: "unavailable"; readonly reason: string };

interface GroupCapsView {
  readonly group: SeatGroup;
  /** The host's name for the group's containment, which the wire calls its slice. */
  readonly hostName: string;
  readonly caps: HeldCaps;
}

/** One scope in the group, with the seat this daemon runs in it, undefined for a scope it runs no seat in. */
interface GroupSeatView {
  readonly seat: SeatName | undefined;
  readonly group: SeatGroup;
  readonly scope: string;
}

interface GroupStatusView extends Omit<GroupReading, "scopes"> {
  readonly group: SeatGroup;
  /** The host's name for the group's containment, which the wire calls its slice. */
  readonly hostName: string;
  /** In the order of their scopes' names. */
  readonly seats: readonly GroupSeatView[];
}

interface GroupsService {
  /** Sets the caps asked on the group, keeping the rest, and answers every cap the group then holds. */
  set(group: string, caps: unknown): Promise<Result<GroupCapsView, GroupsFailure>>;
  status(group: string): Promise<Result<GroupStatusView, GroupsFailure>>;
}

interface GroupsDeps {
  readonly containment: GroupContainment;
  /** The most a caller may set each of a group's caps to. */
  readonly ceilings: CapCeilings;
  /** The seat this daemon runs in a scope, which names each scope a group's status lists. */
  readonly seats: { seatOfScope(scope: string): SeatName | undefined };
}

function groupOf(raw: string): Result<SeatGroup, GroupsFailure> {
  const group = parseSeatGroup(raw);
  if (!group.ok) {
    return err({ kind: "malformed", reason: group.error });
  }
  return group;
}

async function readGroup(deps: GroupsDeps, group: SeatGroup): Promise<Result<GroupReading, GroupsFailure>> {
  const reading = await deps.containment.read(group);
  if (!reading.ok) {
    return err({ kind: "unavailable", reason: reading.error });
  }
  return reading;
}

async function setCaps(
  deps: GroupsDeps,
  request: { readonly group: string; readonly caps: unknown },
): Promise<Result<GroupCapsView, GroupsFailure>> {
  const group = groupOf(request.group);
  if (!group.ok) {
    return group;
  }
  const caps = parseCaps(request.caps, { subject: "caps", isNoneAllowed: true });
  if (!caps.ok) {
    return err({ kind: "malformed", reason: caps.error });
  }
  const above = capAboveCeiling(caps.value, deps.ceilings);
  if (above !== undefined) {
    return err({ kind: "capAboveCeiling", reason: above });
  }
  const set = await deps.containment.setCaps(group.value, caps.value);
  if (!set.ok) {
    return err({ kind: "unavailable", reason: set.error });
  }
  const reading = await readGroup(deps, group.value);
  if (!reading.ok) {
    return reading;
  }
  return ok({ group: group.value, hostName: deps.containment.nameOf(group.value), caps: reading.value.caps });
}

async function statusOf(deps: GroupsDeps, raw: string): Promise<Result<GroupStatusView, GroupsFailure>> {
  const group = groupOf(raw);
  if (!group.ok) {
    return group;
  }
  const reading = await readGroup(deps, group.value);
  if (!reading.ok) {
    return reading;
  }
  const { scopes, ...use } = reading.value;
  const seats = [...scopes]
    .sort((left, right) => left.scope.localeCompare(right.scope))
    .map((held) => ({ seat: deps.seats.seatOfScope(held.scope), group: held.group, scope: held.scope }));
  return ok({ group: group.value, hostName: deps.containment.nameOf(group.value), ...use, seats });
}

function createGroupsService(deps: GroupsDeps): GroupsService {
  return {
    set: (group: string, caps: unknown) => setCaps(deps, { group, caps }),
    status: (group: string) => statusOf(deps, group),
  };
}

export type { GroupCapsView, GroupSeatView, GroupStatusView, GroupsDeps, GroupsFailure, GroupsService };
export { createGroupsService };
