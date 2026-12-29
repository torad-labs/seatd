import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Result } from "@seatd/protocol/protocol-result";
import type { GroupSetResult, GroupStatusResult } from "@seatd/protocol/verb-group";
import type { ClientFailure } from "./client-failure.ts";
import type { GroupClientVerbs } from "./group-verbs.types.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";

export function groupVerbsOf(connection: SeatdConnection): GroupClientVerbs {
  return {
    groupSet: (group: string, caps: JsonObject): Promise<Result<GroupSetResult, ClientFailure>> =>
      connection.sendVerb("groupSet", { group, caps }),
    groupStatus: (group: string): Promise<Result<GroupStatusResult, ClientFailure>> =>
      connection.sendVerb("groupStatus", { group }),
  };
}

export type { GroupClientVerbs } from "./group-verbs.types.ts";
