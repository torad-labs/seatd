import type { SeatdClient } from "@seatd/client/seatd-client";
import type { ChildSeatNews } from "./pipe-child-seats.types.ts";

/** Who asks for lines, as far as the daemon's news of child seats goes. */
interface NewsAsking {
  readonly asker: {
    /** The connection whose asks last carried the daemon's news of child seats; a new one knows none of it. */
    newsClient: SeatdClient | undefined;
  };
  readonly childSeats?: ChildSeatNews | undefined;
}

/**
 * Says whether the ask about to go out carries the daemon's news of child seats. The daemon keeps its news for the
 * connection that asked. One made anew, as after a restart of seatd between two asks, knows none of it, so there the
 * news stops being heard first, and the ask reads the program's seats once.
 */
function hearNewsOn(asking: NewsAsking, client: SeatdClient, isCarried: boolean): void {
  const { asker, childSeats } = asking;
  if (asker.newsClient !== client) {
    childSeats?.hearsNews(false);
    asker.newsClient = client;
  }
  childSeats?.hearsNews(isCarried);
}

export { hearNewsOn };
