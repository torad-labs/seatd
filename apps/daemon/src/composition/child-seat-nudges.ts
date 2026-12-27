import type { ScopedEventActivity } from "#features/events/event.types.ts";
import type { EventService } from "#features/events/events.service.ts";
import type { SeatService } from "#features/seats/seat.service.ts";
import { parsePrincipal } from "#kernel/principal.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/*
 * A seat started from inside a pipe seat names that seat as its requester (`seat:<parent>`). When such a seat begins,
 * changes activity or ends, the parent's launcher is told on its held `pipeInput` ask, so it shows the seat's task
 * when that happens instead of reading the roster on a clock (docs/architecture.md). The news rides the event service's
 * own notices, after every observer had them, so it takes no observer's place and output never reaches it.
 */

type Seats = Pick<SeatService, "summary" | "pipes">;

function tellParent(seats: Seats | undefined, seat: SeatName): void {
  const requester = seats?.summary(seat)?.launch?.requester;
  if (seats === undefined || requester === undefined) {
    return;
  }
  const principal = parsePrincipal(requester);
  if (principal.ok && principal.value.kind === "seat") {
    seats.pipes.inputs.childSeatsChanged(principal.value.seat);
  }
}

/**
 * The event service, with a seat's start, activity and end also told to the launcher of the pipe seat that started it.
 * The seats are built from the events, so they are asked for when a notice comes.
 */
export function nudgingParents(events: EventService, seatsOf: () => Seats | undefined): EventService {
  // Activity is noted on every reading; only a change is news.
  const lastActivity = new Map<SeatName, ScopedEventActivity>();
  return {
    ...events,
    spawned: (...notice: Parameters<EventService["spawned"]>): void => {
      events.spawned(...notice);
      lastActivity.delete(notice[0]);
      tellParent(seatsOf(), notice[0]);
    },
    activityChanged: (...reading: Parameters<EventService["activityChanged"]>): void => {
      const [seat, activity] = reading;
      events.activityChanged(...reading);
      if (lastActivity.get(seat) !== activity) {
        lastActivity.set(seat, activity);
        tellParent(seatsOf(), seat);
      }
    },
    exited: (...notice: Parameters<EventService["exited"]>): void => {
      events.exited(...notice);
      lastActivity.delete(notice[0]);
      tellParent(seatsOf(), notice[0]);
    },
  };
}
