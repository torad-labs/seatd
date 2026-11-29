import type { Result } from "@seatd/protocol/protocol-result";
import { SEAT_RENAME_CAPABILITY, type SeatRenameResult } from "@seatd/protocol/verb-seat-rename";
import type { ClientFailure } from "./client-failure.ts";
import { unadvertisedFailure } from "./launch-capabilities.service.ts";
import type { NameClientVerbs } from "./name-verbs.types.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";

export function nameVerbsOf(connection: SeatdConnection): NameClientVerbs {
  return {
    seatRename: (seat: string, to: string): Promise<Result<SeatRenameResult, ClientFailure>> => {
      if (!connection.hello.capabilities.includes(SEAT_RENAME_CAPABILITY)) {
        return Promise.resolve({ ok: false, error: unadvertisedFailure(SEAT_RENAME_CAPABILITY) });
      }
      return connection.sendVerb("seatRename", { seat, to });
    },
  };
}

export type { NameClientVerbs } from "./name-verbs.types.ts";
