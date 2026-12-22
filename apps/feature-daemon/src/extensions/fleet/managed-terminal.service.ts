import type { TerminalTurnReading } from "@seatd/protocol/terminal-turn";
import type { StoredDelivery } from "#features/messaging/delivery.types.ts";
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
  onEnded?(): void;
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

/**
 * Ends the terminal of a session, and says whether it is gone. A person may be attached to it still: it is the
 * session's all the same. A seat of that name that does not carry the session's source is somebody else's: the name
 * is free again once a session is over.
 */
async function endTerminal({ features: { seats } }: TerminalDeps, record: Session): Promise<boolean> {
  if (!hasTerminal(record)) {
    return true;
  }
  const { seat, source } = record;
  const terminal = terminalOf(seat);
  const isGone = (): boolean => {
    const left = seats.summary(terminal);
    return left?.episodeLabel !== source || (left.hasExited && left.scope === undefined);
  };
  if (!isGone()) {
    await seats.kill(terminal, source);
  }
  return isGone();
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
  deps.onEnded?.();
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

/** Whether no key of a failed message reached the terminal, so that offering it again says nothing twice. */
function isUntyped(deps: ManagedDeps, sent: StoredDelivery): boolean {
  const { failureKind, failureReason, holdReason } = sent;
  if (holdReason !== undefined && failureReason === holdReason) {
    return true;
  }
  return (failureKind ?? deps.failureKindOf(failureReason)) !== null;
}

/** What became of one message sent to a terminal seat. `unbound`: no record will ever say, so nothing may be claimed. */
function terminalTurn(deps: ManagedDeps, messageId: string): TerminalTurnReading {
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

/** Whether the program of a session's terminal ended by itself and well. The bridge beside it cannot tell. */
function hasTerminalFinished(deps: Pick<ManagedDeps, "episodes">, record: Session): boolean {
  if (!hasTerminal(record)) {
    return false;
  }
  const last = deps.episodes.latestOf(terminalOf(record.seat));
  return (
    last?.label === record.source && last.terminal?.reason === "natural" && last.terminal.exit?.code === 0
  );
}

export { endingTerminal, endTerminal, hasTerminal, hasTerminalFinished, terminalOf, terminalTurn };
