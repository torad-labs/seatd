/** The part of a delivery its meaning is read from: the daemon's own facts, never the words of its reason. */
interface DeliveryFacts {
  readonly state: string;
  /** How many times Enter was pressed for it. */
  readonly attempts: number;
  /** `terminal`, `channel` or `pipe`; anything else, as from a daemon that names no route, gives no account of it. */
  readonly route: string;
  /** The kind the daemon gave a failure that sent the seat no key; anything else is ground for no claim. */
  readonly failureKind: string;
  /** What a message not sent yet waits for; anything else is ground for no claim. */
  readonly waitsFor: string;
  readonly recipient: string;
}

/**
 * What a state tells the one who sent the message, and the one step that settles what it leaves open. Either is
 * absent when the daemon's facts give no ground for it.
 */
interface DeliveryMeaning {
  readonly means: string | undefined;
  readonly next: string | undefined;
}

const NO_MEANING: DeliveryMeaning = { means: undefined, next: undefined };

function only(means: string): DeliveryMeaning {
  return { means, next: undefined };
}

/** What an earlier daemon saw of a draft that failed a message: text at the look that began the wait and at the one that ended it. */
const DRAFT_STAYED =
  "nothing was typed: the seat's input held text when the wait for it began and still held text when it ended, and that text was left as it is";

function failedMeaning(row: DeliveryFacts): DeliveryMeaning {
  switch (row.failureKind) {
    case "draft-in-input":
      return {
        means: DRAFT_STAYED,
        next: `seatd submit-draft ${row.recipient} shows that text and presses nothing; send again once the input is empty`,
      };
    case "draft-in-composer":
      return {
        means: DRAFT_STAYED,
        next: `seatd read-screen ${row.recipient} shows that text; send again once the input is empty`,
      };
    case "screen-holds-text":
      return {
        means:
          "nothing was typed: seatd knows no input box for this seat's program, so it types a message only into an empty screen",
        next: `seatd read-screen ${row.recipient} shows its screen; seatd type ${row.recipient} types into the seat as it is, with no delivery verdict`,
      };
    case "input-hidden":
    case "input-not-shown":
      return only("nothing was typed into the seat, so sending it again is safe");
    case "launcher-not-asking":
      return only(
        "the seat's launcher was not asking for input, so nothing was written and sending again is safe",
      );
    case "withdrawn":
      return only("it was taken back before anything of it was sent, and does not go");
    default:
      // Any other failure may have left text in the seat, and only the daemon's reason says what happened.
      return NO_MEANING;
  }
}

const NOTHING_SENT = "nothing was sent, and the message goes by itself";

/** What a message not sent yet waits for, and what lets it go sooner. Undefined for one that waits only its turn. */
function waitingMeaning(row: DeliveryFacts): DeliveryMeaning | undefined {
  switch (row.waitsFor) {
    case "modal-held":
      return {
        means: `the seat shows a dialog: ${NOTHING_SENT} once someone answers it`,
        next: `seatd read-screen ${row.recipient} shows the dialog`,
      };
    case "modal-probe-failed":
      return only(`the seat's screen could not be read: ${NOTHING_SENT} once it can be`);
    case "draft-in-input":
      return {
        means: `the seat's input holds text someone may be writing, which is left as it is: ${NOTHING_SENT} once the input is empty`,
        next: `seatd submit-draft ${row.recipient} shows that text and presses nothing`,
      };
    case "draft-in-composer":
      return {
        means: `the seat's input holds text someone may be writing, which is left as it is: ${NOTHING_SENT} once the input is empty`,
        next: `seatd read-screen ${row.recipient} shows that text`,
      };
    case "screen-holds-text":
      return {
        means:
          "seatd knows no input box for this seat's program, so it types a message only into an empty screen: nothing was sent, and the message fails if the text stays",
        next: `seatd type ${row.recipient} types into the seat as it is, with no delivery verdict`,
      };
    case "input-not-shown":
      return only(`the seat's program has not drawn its input: ${NOTHING_SENT} once it has`);
    case "launcher-busy":
      return only(
        `the session is switching or clearing, or takes another line first: ${NOTHING_SENT} once that is through`,
      );
    case "terminal-unreachable":
      return only(
        `seatd cannot reach the holder of the seat's terminal, or it is behind with its input: ${NOTHING_SENT} once that is over`,
      );
    case "launcher-not-asking":
      return only(
        `the launcher has not asked for input: ${NOTHING_SENT} once it reconnects to this session. To cancel, use seatd withdraw-message with the message ID`,
      );
    case "seat-reconnecting":
      return only(
        "the seat's launcher is not connected or asks for no input: nothing was sent, and the message goes once it asks again, or fails if it does not",
      );
    default:
      return undefined;
  }
}

/** A message typed into the seat's terminal: what the closed loop saw of it. */
function typedMeaning(row: DeliveryFacts): DeliveryMeaning {
  switch (row.state) {
    case "actuating":
      return only(
        "at the seat now: being typed, or waiting for a dialog to close, for its input box to be drawn, or for text in its input to clear",
      );
    case "actuated":
      // No Enter counted: the loop pasted and did not see its text, or a restart cut the turn short, after which
      // seatd knows neither whether it pasted nor whether it pressed Enter.
      if (row.attempts === 0) {
        return {
          means:
            "seatd did not see this message entered: its text may sit unsent in the seat's input, the seat may have taken it, or it may never have been typed",
          next: `seatd read-screen ${row.recipient} before sending it again`,
        };
      }
      return only(
        "typed and entered; the seat's transcript does not show it yet (a busy program keeps it in its own queue)",
      );
    default:
      if (row.attempts === 0) {
        return {
          means:
            "never seen in the seat's transcript, and seatd did not see it entered: its text may sit unsent in the seat's input, the seat may have taken it, or it may never have been typed",
          next: `seatd read-screen ${row.recipient} before sending it again`,
        };
      }
      return {
        means:
          "typed and entered, but never seen in the seat's transcript: it may have been read, wait in the program's queue, or sit unsent in its input",
        next: `seatd read-screen ${row.recipient} before sending it again`,
      };
  }
}

/**
 * A message that goes over the program's channel or as a line to a pipe seat: no key is typed for it. A send that
 * threw, or a daemon restart in the middle of its turn, leaves seatd not knowing whether it went, so no state here
 * says that it did.
 */
function handedMeaning(row: DeliveryFacts, how: string): DeliveryMeaning {
  switch (row.state) {
    case "actuating":
      return only(`at the seat now: being ${how}`);
    case "actuated":
      return only(`its turn to be ${how} is over; the seat's transcript does not show it yet`);
    default:
      return only(
        "never seen in the seat's transcript: it may have been read, or may never have reached the seat's program",
      );
  }
}

/** The states between accepted and settled, whose meaning depends on how the message travels. */
function inFlightMeaning(row: DeliveryFacts): DeliveryMeaning {
  switch (row.route) {
    case "terminal":
      return typedMeaning(row);
    case "channel":
      return handedMeaning(row, "sent over the program's message channel");
    case "pipe":
      return handedMeaning(row, "handed to the seat's program as a line");
    default:
      return NO_MEANING;
  }
}

/**
 * What a `deliveryStatus` row means for its sender. `queued` is an acceptance and promises no delivery; only
 * `confirmed` is one. A failure is called safe to send again only where the daemon names a kind that sent no key,
 * and an unverifiable message never is: it may have been read.
 */
export function deliveryMeaning(row: DeliveryFacts): DeliveryMeaning {
  switch (row.state) {
    case "queued":
      return (
        waitingMeaning(row) ?? only("accepted and waiting for its turn at the seat; nothing sent to it yet")
      );
    case "actuating":
      return waitingMeaning(row) ?? inFlightMeaning(row);
    case "actuated":
    case "unverifiable":
      return inFlightMeaning(row);
    case "confirmed":
      return only("delivered: the seat's program took it");
    case "failed":
      return failedMeaning(row);
    default:
      return NO_MEANING;
  }
}
