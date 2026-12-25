import type { TerminalTurnReading } from "@seatd/protocol/terminal-turn";
import type { StoredDelivery } from "#features/messaging/delivery.types.ts";
import type { StoredEpisode } from "#features/seats/episode.repository.ts";
import type { ProcessSpec, SeatLauncher, SeatProcess } from "#features/seats/seat-launcher.port.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { Registration } from "./managed.port.ts";
import type { ManagedDeps } from "./task-store.port.ts";

/*
 * A managed session somebody can take over: its launcher drives a bridge, and the program itself runs in a terminal
 * seat beside it (docs/managed-pipes.md, "Terminal sessions"). The bridge types through the outbox like any client.
 * This says what became of what it typed, from the program's transcript alone, and ends the terminal with its session.
 */

/** What ending a terminal takes of the daemon, and of the session it is of. */
interface TerminalDeps {
  readonly features: {
    readonly seats: Pick<ManagedDeps["features"]["seats"], "awaitSpawns" | "kill" | "summary">;
  };
  readonly io: Pick<ManagedDeps["io"], "facts" | "logger">;
  /** Told once a session's launcher has ended, and its terminal with it. */
  onEnded?(launchKey: string): void;
}
/** What reading a message's fate takes of the daemon. */
interface TurnDeps extends Pick<ManagedDeps, "failureKindOf"> {
  readonly features: {
    readonly messaging: Pick<ManagedDeps["features"]["messaging"], "deliveryStatus">;
    readonly seats: Summaries;
  };
  readonly io: Pick<ManagedDeps["io"], "terminalRules" | "terminalTurn">;
}
type Session = Pick<Registration, "seat" | "source" | "adapter" | "request">;

const TERMINAL_ADAPTER = "terminal";
const SUFFIX = "-tty";

/** The terminal seat of a session, by the session's own seat. */
function terminalOf(seat: SeatName): SeatName {
  const name = parseSeatName(`${seat}${SUFFIX}`);
  if (!name.ok) {
    throw new Error("the session's name leaves no room for its terminal's");
  }
  return name.value;
}

function hasTerminal({ adapter, request }: Session): boolean {
  return (adapter ?? request.template.adapter) === TERMINAL_ADAPTER;
}

type Summaries = Pick<ManagedDeps["features"]["seats"], "summary">;
/** Whether nothing is left of the session's terminal. How its program ended is known only from then on. */
function isTerminalGone(seats: Summaries, record: Session): boolean {
  if (!hasTerminal(record)) {
    return true;
  }
  const left = seats.summary(terminalOf(record.seat));
  return left?.episodeLabel !== record.source || (left.hasExited && left.scope === undefined);
}
/** Whether the program of the session's terminal still runs, for a session that has one. */
function isTerminalLive(seats: Summaries, record: Session): boolean {
  const left = seats.summary(terminalOf(record.seat));
  return left?.episodeLabel === record.source && !left.hasExited;
}

/**
 * Ends the terminal of a session, and says whether it is gone. A person may be attached to it still: it is the
 * session's all the same. A seat of that name that does not carry the session's source is somebody else's: the name
 * is free again once a session is over.
 */
async function endTerminal({ features: { seats } }: TerminalDeps, record: Session): Promise<boolean> {
  if (!hasTerminal(record)) {
    return true;
  }
  if (!isTerminalGone(seats, record)) {
    await seats.kill(terminalOf(record.seat), record.source);
  }
  return isTerminalGone(seats, record);
}

async function endWith(
  deps: TerminalDeps,
  record: Session,
  launcher: Pick<SeatProcess, "pid" | "exited">,
): Promise<void> {
  await launcher.exited;
  // A daemon that closes lets go of a launcher that goes on running.
  if (deps.io.facts.identity(launcher.pid).kind !== "absent") {
    return;
  }
  if (hasTerminal(record)) {
    // It may have been asked for just before, and one that is still starting cannot be ended yet.
    await deps.features.seats.awaitSpawns(terminalOf(record.seat));
  }
  await endTerminal(deps, record);
  deps.onEnded?.(record.request.launchKey);
}

/** `launcher`, for a session whose terminal is to end as soon as the launcher has, however that ended. */
function endingTerminal(deps: TerminalDeps, record: Session, launcher: SeatLauncher): SeatLauncher {
  return {
    async spawn(spec: ProcessSpec): ReturnType<SeatLauncher["spawn"]> {
      const started = await launcher.spawn(spec);
      if (started.ok) {
        endWith(deps, record, started.value).catch((error: unknown) =>
          deps.io.logger.warn("managed terminal not ended with its launcher", {
            seat: record.seat,
            kind: typeof error,
          }),
        );
      }
      return started;
    },
  };
}

const UNREAD: TerminalTurnReading = {
  state: "waiting",
  at: null,
  isOpener: false,
  reply: null,
  isInterrupted: false,
  others: [],
  reason: null,
  isUnsent: false,
};

function unbound(reason: string): TerminalTurnReading {
  return { ...UNREAD, state: "unbound", reason };
}

/**
 * Whether no key of a failed message reached the terminal, so that offering it again says nothing twice. A message
 * somebody withdrew is not to be offered again.
 */
function isUntyped(deps: TurnDeps, sent: StoredDelivery): boolean {
  const { failureKind, failureReason, holdReason } = sent;
  // Earlier daemons failed a message held for a dialog with the hold as its reason. Their stored rows are still read.
  if (holdReason !== undefined && failureReason === holdReason) {
    return true;
  }
  const kind = failureKind ?? deps.failureKindOf(failureReason);
  return kind !== null && kind !== "withdrawn";
}

/** What became of one message sent to a terminal seat. `unbound`: no record will ever say, so nothing may be claimed. */
function terminalTurn(deps: TurnDeps, messageId: string): TerminalTurnReading {
  const { messaging, seats } = deps.features;
  const sent = messaging.deliveryStatus(messageId);
  if (sent === undefined) {
    return unbound("unknown message");
  }
  if (sent.state === "failed" || sent.state === "unverifiable") {
    return {
      ...unbound(sent.failureReason ?? "the message was not confirmed"),
      isUnsent: sent.state === "failed" && isUntyped(deps, sent),
    };
  }
  const program = seats.summary(sent.recipient)?.launch?.argv?.[0];
  if (program === undefined) {
    return unbound("the terminal has ended");
  }
  const rules = deps.io.terminalRules(program);
  if (rules === undefined) {
    return unbound(`the harness profile of ${program} does not say how its transcript ends a turn`);
  }
  if (sent.state === "queued") {
    return { ...UNREAD, state: "queued" };
  }
  if (sent.claim === undefined) {
    if (sent.state === "confirmed") {
      return unbound("the message is too short to be told from others in the transcript");
    }
    return UNREAD;
  }
  // The transcript it was confirmed in is the one its turn is in, whatever session the program has begun since.
  const { path, ordinal } = sent.claim;
  const turn = deps.io.terminalTurn(path, { input: sent.text, ordinal, rules });
  if (turn === undefined) {
    return unbound("the transcript no longer holds the message");
  }
  return { ...UNREAD, ...turn };
}

/** The last run of the session's terminal, if it has had one. By its label: a person may have renamed its seat. */
function terminalRun(deps: Pick<ManagedDeps, "episodes">, record: Session): StoredEpisode | undefined {
  if (!hasTerminal(record)) {
    return;
  }
  return deps.episodes.latestLabeled(record.source);
}
/** Whether the program of a session's terminal ended by itself and well. The bridge beside it cannot tell. */
function hasTerminalFinished(deps: Pick<ManagedDeps, "episodes">, record: Session): boolean {
  const terminal = terminalRun(deps, record)?.terminal;
  return terminal?.reason === "natural" && terminal.exit?.code === 0;
}

export {
  endingTerminal,
  endTerminal,
  hasTerminal,
  hasTerminalFinished,
  isTerminalGone,
  isTerminalLive,
  terminalOf,
  terminalRun,
  terminalTurn,
};
