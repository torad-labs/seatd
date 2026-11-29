import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Result } from "@seatd/protocol/protocol-result";
import { SEAT_GROUPS_CAPABILITY } from "@seatd/protocol/seat-placement";
import type { GroupSetResult, GroupStatusResult } from "@seatd/protocol/verb-group";
import type { ClientFailure } from "./client-failure.ts";
import type { GroupClientVerbs } from "./group-verbs.types.ts";
import { unadvertisedFailure } from "./launch-capabilities.service.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";

/** Why a request that needs `seat-groups` is not sent to a daemon that does not list it. */
function seatGroupsUnadvertised(): ClientFailure {
  return unadvertisedFailure(SEAT_GROUPS_CAPABILITY);
}

export function groupVerbsOf(connection: SeatdConnection): GroupClientVerbs {
  const hasCapability = (): boolean => connection.hello.capabilities.includes(SEAT_GROUPS_CAPABILITY);
  return {
    groupSet: (group: string, caps: JsonObject): Promise<Result<GroupSetResult, ClientFailure>> => {
      if (!hasCapability()) {
        return Promise.resolve({ ok: false, error: seatGroupsUnadvertised() });
      }
      return connection.sendVerb("groupSet", { group, caps });
    },
    groupStatus: (group: string): Promise<Result<GroupStatusResult, ClientFailure>> => {
      if (!hasCapability()) {
        return Promise.resolve({ ok: false, error: seatGroupsUnadvertised() });
      }
      return connection.sendVerb("groupStatus", { group });
    },
  };
}

export type { GroupClientVerbs } from "./group-verbs.types.ts";
