/** The part of a delivery its meaning is read from. */
interface DeliveryFacts {
  readonly state: string;
  /** How many times Enter was pressed for it. */
  readonly attempts: number;
  readonly failureReason: string | undefined;
  readonly recipient: string;
}

/**
 * What a state tells the one who sent the message, and the one step that settles what it leaves open. Either is
 * absent when the state or the daemon's reason gives no ground for it.
 */
interface DeliveryMeaning {
  readonly means: string | undefined;
  readonly next: string | undefined;
}

/** How the daemon's reason begins when the seat's input already held text at the message's turn. */
const DRAFT_REASON_START = "draft in the input box";
/** How the daemon's reason ends when it sent the seat no key for the message. */
const NOTHING_PASTED = "nothing pasted";

const NO_MEANING: DeliveryMeaning = { means: undefined, next: undefined };

function failedMeaning(row: DeliveryFacts): DeliveryMeaning {
  const reason = row.failureReason ?? "";
  if (reason.startsWith(DRAFT_REASON_START)) {
    return {
      means: "nothing was typed: the seat's input box already held text, which was left as it is",
      next: `seatd read-screen ${row.recipient} shows that text; seatd submit-draft ${row.recipient} submits it; send again once the box is empty`,
    };
  }
  if (reason.endsWith(NOTHING_PASTED)) {
    return { means: "nothing was typed into the seat, so sending it again is safe", next: undefined };
  }
  // Any other reason may have left text in the seat, and only the daemon's reason says what happened.
  return NO_MEANING;
}

function typedMeaning(row: DeliveryFacts): DeliveryMeaning {
  if (row.attempts === 0) {
    return {
      means: "pasted, but the paste was not seen in the input box, so Enter was not pressed",
      next: `seatd read-screen ${row.recipient} shows whether the text sits in the box`,
    };
  }
  return {
    means:
      "typed and entered; the seat's transcript does not show it yet (a busy program keeps it in its own queue)",
    next: undefined,
  };
}

/**
 * What a `deliveryStatus` row means for its sender. `queued` is an acceptance and promises no delivery; only
 * `confirmed` is one. A failure is called safe to send again only where the daemon's own reason says it typed
 * nothing, and an unverifiable message never is: it may have been read.
 */
export function deliveryMeaning(row: DeliveryFacts): DeliveryMeaning {
  switch (row.state) {
    case "queued":
      return { means: "accepted and waiting for its turn at the seat; nothing typed yet", next: undefined };
    case "actuating":
      return { means: "at the seat now: being typed, or held while a dialog shows", next: undefined };
    case "actuated":
      return typedMeaning(row);
    case "confirmed":
      return { means: "delivered: the seat's transcript shows it", next: undefined };
    case "unverifiable":
      return {
        means:
          "typed, but never seen in the seat's transcript: it may have been read, wait in the program's queue, or sit unsent in its input box",
        next: `seatd read-screen ${row.recipient} before sending it again`,
      };
    case "failed":
      return failedMeaning(row);
    default:
      return NO_MEANING;
  }
}
