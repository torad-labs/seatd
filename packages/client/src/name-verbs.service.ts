import type { Result } from "@seatd/protocol/protocol-result";
import type { SeatRenameResult } from "@seatd/protocol/verb-seat-rename";
import type { ClientFailure } from "./client-failure.ts";
import type { NameClientVerbs } from "./name-verbs.types.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";

export function nameVerbsOf(connection: SeatdConnection): NameClientVerbs {
  return {
    seatRename: (seat: string, to: string): Promise<Result<SeatRenameResult, ClientFailure>> =>
      connection.sendVerb("seatRename", { seat, to }),
  };
}
