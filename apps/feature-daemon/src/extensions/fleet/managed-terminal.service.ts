import type { TerminalTurnReading } from "@seatd/protocol/managed-pipes";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { ManagedDeps } from "./task-store.port.ts";

/*
 * A managed session somebody can take over: its launcher drives a bridge, and the program itself runs in a terminal
 * seat beside it (docs/managed-pipes.md, "Terminal sessions"). The bridge types through the outbox like any client.
 * This says what became of what it typed, from the program's transcript alone, and ends the terminal with its session.
 */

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

const UNREAD: TerminalTurnReading = {
  state: "waiting",
  isOpener: false,
  reply: null,
  others: [],
  reason: null,
  isUnsent: false,
};

function unbound(reason: string): TerminalTurnReading {
  return { ...UNREAD, state: "unbound", reason };
}

/** What became of one message sent to a terminal seat. `unbound`: no record will ever say, so nothing may be claimed. */
function terminalTurn(deps: ManagedDeps, messageId: string): TerminalTurnReading {
  const { messaging, sessions, seats } = deps.features;
  const sent = messaging.deliveryStatus(messageId);
  if (sent === undefined) {
    return unbound("unknown message");
  }
  if (sent.state === "failed" || sent.state === "unverifiable") {
    return {
      ...unbound(sent.failureReason ?? "the message was not confirmed"),
      isUnsent: sent.state === "failed" && sent.failureKind !== undefined,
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
  if (sent.state !== "confirmed") {
    return UNREAD;
  }
  const session = sessions?.inspectSession(sent.recipient);
  const path = session?.candidates.find(({ sessionId }) => sessionId === session.sessionId)?.path;
  if (path === undefined) {
    return UNREAD;
  }
  return {
    ...UNREAD,
    ...deps.io.terminalTurn(path, { input: sent.text, from: sent.baselineBytes ?? 0, rules }),
  };
}

export { TERMINAL_ADAPTER, terminalOf, terminalTurn };
