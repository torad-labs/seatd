import type { Result } from "@seatd/protocol/protocol-result";
import type { SeatRenameResult } from "@seatd/protocol/verb-seat-rename";
import type { ClientFailure } from "./client-failure.ts";

/** `seatRename`, behind `seat-rename` (docs/architecture.md section 5). */
export interface NameClientVerbs {
  /**
   * Calls the seat `seat`, by any name it answers to, `to` from now on. A running seat keeps answering to the name
   * its process was launched under for that process's life; a declared seat that is not running is renamed in its
   * declaration. Refused for a name another seat holds or answers to, or one no seat may have.
   */
  seatRename(seat: string, to: string): Promise<Result<SeatRenameResult, ClientFailure>>;
}
