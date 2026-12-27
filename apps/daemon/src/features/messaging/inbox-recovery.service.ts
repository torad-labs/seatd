import type { InboxMessageAnswer } from "@seatd/protocol/inbox";
import type { Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { InboxSeat, InboxSeats } from "./inbox-seats.port.ts";
import { isHandedLine } from "./pipe-queue-message.service.ts";
import type { TurnInboxRepository } from "./turn-inbox.repository.ts";
import type { StoredTurnMessage, WallMs } from "./turn-inbox.types.ts";
import { storedAnswerOf } from "./turn-inbox-answers.service.ts";
import { endedRunAnswer, isWaiting, restartedAnswer } from "./turn-inbox-endings.service.ts";

interface Recovery {
  readonly seats: InboxSeats;
  readonly inbox: TurnInboxRepository;
  readonly logger: Logger;
  now(): WallMs;
  isReady(): boolean;
}

function finish(
  inbox: TurnInboxRepository,
  end: {
    readonly row: StoredTurnMessage;
    readonly answer: InboxMessageAnswer;
    readonly at: WallMs;
  },
): void {
  const { row, answer, at } = end;
  inbox.update({
    ...row,
    stage: "final",
    answers: [...row.answers, storedAnswerOf(answer)],
    finalAt: at,
    updatedAt: at,
  });
}

function restoreWaiting(deps: Recovery, seat: InboxSeat): readonly StoredTurnMessage[] {
  return deps.inbox.openOf(seat.key).filter((row) => {
    if (row.run !== seat.run) {
      return false;
    }
    if ((isWaiting(row) || isHandedLine(row)) && (row.seam.kind === "pipe") === seat.isPipe) {
      return true;
    }
    try {
      finish(deps.inbox, { row, answer: restartedAnswer(row), at: deps.now() });
    } catch (error) {
      deps.logger.error("the inbox could not settle a row at restart", { seat: seat.key, id: row.id, error });
    }
    return false;
  });
}

async function checkSeat(deps: Recovery, seat: SeatName): Promise<boolean> {
  try {
    const rows = deps.inbox.openOf(seat);
    const currentRun = (): number | undefined =>
      deps.seats.list().find((candidate) => candidate.key === seat)?.run;
    const initialRun = currentRun();
    const absent = new Map<number, Promise<boolean>>();
    let isUnresolved = false;
    for (const row of rows) {
      if (initialRun === undefined && row.seam.kind === "pipe" && !absent.has(row.run)) {
        absent.set(row.run, deps.seats.isPipeRunAlive?.({ seat, run: row.run }) ?? Promise.resolve(false));
      }
    }
    const results = await Promise.all([...absent].map(async ([run, live]) => [run, await live] as const));
    const stillAlive = new Map(results);
    if (!deps.isReady()) {
      return true;
    }
    const current = deps.seats.list().find((candidate) => candidate.key === seat);
    const nowRun = current?.run;
    for (const row of rows) {
      if (row.run === nowRun) {
        isUnresolved ||= current?.canTakeTurns === false;
      } else if (nowRun === undefined && stillAlive.get(row.run) === true) {
        isUnresolved = true;
      } else {
        finish(deps.inbox, { row, answer: endedRunAnswer(row, "seat-gone"), at: deps.now() });
      }
    }
    return isUnresolved;
  } catch (error) {
    deps.logger.error("the inbox could not check a seat's retained rows", { seat, error });
    return true;
  }
}

/** Discover rows of seats that never reopen a socket, then keep checking only unresolved runs. */
async function settleEndedRuns(deps: Recovery, candidates: Set<SeatName>): Promise<void> {
  await Promise.all(
    [...candidates].map(async (seat): Promise<void> => {
      if (!(await checkSeat(deps, seat))) {
        candidates.delete(seat);
      }
    }),
  );
}

function discoverOpenSeats(deps: Pick<Recovery, "inbox" | "logger">, candidates: Set<SeatName>): boolean {
  try {
    for (const row of deps.inbox.listOpen()) {
      candidates.add(row.seat);
    }
    return true;
  } catch (error) {
    deps.logger.error("the inbox could not list the seats with open rows", { error });
    return false;
  }
}

export { discoverOpenSeats, restoreWaiting, settleEndedRuns };
