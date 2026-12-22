import type { TerminalTurnReading } from "@seatd/protocol/managed-pipes";
import type { StoredDelivery } from "#features/messaging/delivery.types.ts";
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
  // The transcript it was confirmed in is the one its turn is in, whatever session the program has begun since.
  if (sent.claim === undefined) {
    return UNREAD;
  }
  return {
    ...UNREAD,
    ...deps.io.terminalTurn(sent.claim.path, { input: sent.text, from: sent.baselineBytes ?? 0, rules }),
  };
}

export { TERMINAL_ADAPTER, terminalOf, terminalTurn };
