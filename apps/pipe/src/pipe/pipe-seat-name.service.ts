import { programNameOf } from "@seatd/client/seat-name";
import { seatNameAt } from "@seatd/client/seat-naming";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { namesHeldBy, readListResult } from "@seatd/protocol/verb-results-roster";

/** What a seat that was given no name is named from. */
interface UnnamedSeat {
  readonly program: string;
  readonly client: SeatdClient;
  /** The names seatd refused this launch because another seat holds them, listed or not. */
  readonly refused: ReadonlySet<string>;
}

/** The standard's name for a program's seat in `cwd`, free among the seats seatd lists and the names it refused. */
async function freeSeatNameIn(cwd: string, input: UnnamedSeat): Promise<string> {
  const listed = await input.client.call("list", { read: readListResult });
  const taken = new Set(input.refused);
  if (listed.ok) {
    for (const name of namesHeldBy(listed.value.seats)) {
      taken.add(name);
    }
  }
  return await seatNameAt({ cwd, session: programNameOf(input.program), taken });
}

export type { UnnamedSeat };
export { freeSeatNameIn };
