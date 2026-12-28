import { displayArgument } from "./help-examples.policy.ts";

/*
 * What `seatd inbox` and `seatd-send --inbox` say of a message that is not known to be read. An `accepted` message
 * is only taken by seatd, so its line names the command that shows how it ended. An `uncertain` one was handed over
 * and seatd cannot tell whether the seat's program read it. seatd never sends such a message again by itself, since
 * the program may have read it, so the person or the calling script is told what is true for the daemon's reason
 * and given the one command that sends the text again under a new id. None of these words is given to the seat.
 */

const PROGRAM = "seatd";
/** Where the command stands for the words `seatd` no longer has: a message that is over keeps no text. */
const TEXT_PLACE = "<text>";

/** The receipts of a message seatd holds and the seat's program has not taken. */
const WAITING_RECEIPTS: ReadonlySet<string> = new Set(["accepted", "held"]);

/** What a command named for later keeps of the one that names it: the root it was given, and `--json`. */
interface InboxInvocation {
  readonly root: string | undefined;
  readonly isJson: boolean;
}

/** One inbox message, as the command that asks of it names it. */
interface InboxMessageRef extends InboxInvocation {
  readonly seat: string;
  readonly id: string;
}

/** A send as it was asked for, less its id: the one that sends the text again gets an id of its own. */
interface InboxResend extends InboxInvocation {
  readonly seat: string;
  readonly fromLabel: string | undefined;
  readonly isProgram: boolean;
  readonly isNow: boolean;
  readonly isWaiting: boolean;
}

/** Why seatd cannot tell whether a message was read, and when sending it again can work, where that is not now. */
interface UncertainWords {
  readonly why: string;
  readonly when?: string;
}

function globalWords(invocation: InboxInvocation): string[] {
  const words: string[] = [];
  if (invocation.root !== undefined) {
    words.push("--root", invocation.root);
  }
  if (invocation.isJson) {
    words.push("--json");
  }
  return words;
}

/** An argv on one line, each word quoted as a shell would need it. */
function commandText(argv: readonly string[]): string {
  return argv.map(displayArgument).join(" ");
}

/** `seatd inbox status <seat> <id>`, as an argv: the command that shows how the message stands or ended. */
function statusArgv(message: InboxMessageRef): string[] {
  const operands = [message.seat, message.id];
  const words = [PROGRAM, ...globalWords(message), "inbox", "status"];
  // A seat or an id that starts with a dash is an operand only after `--`.
  if (operands.some((operand) => operand.startsWith("-"))) {
    words.push("--");
  }
  return [...words, ...operands];
}

/** Whether a send that returned on this receipt left the message waiting: taken by seatd, not by the seat's program. */
function isWaitingReceipt(receipt: string): boolean {
  return WAITING_RECEIPTS.has(receipt);
}

/** The line under an `accepted` message: accepted is not read, and this is how to see what became of it. */
function statusHint(message: InboxMessageRef): string {
  return `To see how it ended: ${commandText(statusArgv(message))}`;
}

/**
 * The command that sends a message again under a new id, up to its text: the send as it was asked for, with no
 * `--id`. The seat comes after `--`, so the text that follows is text whatever it starts with.
 */
function resendArgv(resend: InboxResend): string[] {
  const words = [PROGRAM, ...globalWords(resend), "inbox", "send"];
  if (resend.fromLabel !== undefined) {
    words.push("--from", resend.fromLabel);
  }
  if (resend.isProgram) {
    words.push("--program");
  }
  if (resend.isNow) {
    words.push("--now");
  }
  if (resend.isWaiting) {
    words.push("--wait");
  }
  return [...words, "--", resend.seat];
}

/** That command for a message whose text `seatd` no longer has, the text's place marked. */
function resendTextWithoutWords(resend: InboxResend): string {
  return `${commandText(resendArgv(resend))} ${TEXT_PLACE}`;
}

/**
 * What is true of an `uncertain` message, by the reason the daemon gave (`inbox-answer.types.ts`). The reason is an
 * open word, so one this build does not know is said as it came.
 */
function uncertainWordsOf(seat: string, reason: string): UncertainWords {
  switch (reason) {
    case "write-unconfirmed":
      return { why: `seatd handed it to ${seat}'s program and saw no sign that the program read it` };
    case "seat-gone":
      return {
        why: `${seat} ended while seatd was entering it`,
        when: `once a seat named ${seat} runs`,
      };
    case "no-input-box":
      return {
        why: `${seat} stopped taking turns while seatd was entering it`,
        when: `once ${seat} takes turns`,
      };
    case "terminal-input-refused":
      return {
        why: `${seat}'s terminal stopped taking keys while seatd typed it, so part of it may be in the input box`,
      };
    case "box-changed-after-enter":
      return {
        why: `seatd pressed Enter on it in ${seat} and could not read the input box afterwards`,
      };
    case "entry-error":
      return { why: `seatd raised an error after it began typing it into ${seat}` };
    default:
      return { why: `seatd cannot tell whether it went in (${reason})` };
  }
}

/** The one short sentence: which message of which seat may not have been read. */
function uncertainHeadline(message: Pick<InboxMessageRef, "seat" | "id">): string {
  return `${message.seat} may not have read message ${message.id}`;
}

/** What is true for the reason, as a sentence, with the daemon's own detail when it gave one. */
function uncertainWhy(input: {
  readonly seat: string;
  readonly reason: string;
  readonly detail: string | undefined;
}): string {
  const { why } = uncertainWordsOf(input.seat, input.reason);
  if (input.detail === undefined) {
    return `${why}.`;
  }
  return `${why} (${input.detail}).`;
}

/** The words before the command that sends the message again, saying when it can work where that is not now. */
function resendLead(seat: string, reason: string): string {
  const { when } = uncertainWordsOf(seat, reason);
  if (when === undefined) {
    return "To send it again under a new id:";
  }
  return `To send it again under a new id, ${when}:`;
}

export type { InboxMessageRef, InboxResend };
export {
  commandText,
  isWaitingReceipt,
  resendArgv,
  resendLead,
  resendTextWithoutWords,
  statusArgv,
  statusHint,
  uncertainHeadline,
  uncertainWhy,
};
