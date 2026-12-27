import type { GroupContainment } from "#features/groups/group-containment.port.ts";
import { createGroupsService, type GroupsService } from "#features/groups/groups.service.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { DaemonConfig } from "./daemon-config.ts";

/** What seat groups are built from: the caps' ceilings, the seats that name each scope, and where groups run. */
export interface GroupsDeps {
  readonly config: Pick<DaemonConfig, "groupCapCeilings">;
  readonly seats: {
    seatOfScope(scope: string): SeatName | undefined;
    /** What a seat is called now, which a group's status names it by (docs/architecture.md section 5). */
    nameOf(seat: SeatName): SeatName;
  };
  /** Where groups' seats run together, as composition/containment.ts chose it. */
  readonly containment: GroupContainment;
}

/** Seat groups over the host's containment (28-seat-groups.md). */
export function buildGroups(deps: GroupsDeps): GroupsService {
  return createGroupsService({
    containment: deps.containment,
    ceilings: deps.config.groupCapCeilings,
    seats: {
      seatOfScope: (scope: string): SeatName | undefined => {
        const seat = deps.seats.seatOfScope(scope);
        if (seat === undefined) {
          return undefined;
        }
        return deps.seats.nameOf(seat);
      },
    },
  });
}
