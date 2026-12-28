/*
 * What `seatd help inbox` and `seatd inbox --help` say (docs/harness-profiles.md): the Turn Inbox family's synopsis,
 * each action's synopsis and summary, and the notes shared across actions.
 */

const INBOX_USAGE_LINE: readonly [synopsis: string, summary: string] = [
  "inbox <action> [arguments]",
  "turn-safe messaging over a seat's turn inbox (<root>/inbox/<seat>.sock); run seatd inbox --help",
];

const INBOX_ACTIONS: readonly (readonly [synopsis: string, summary: string])[] = [
  [
    "send <seat> [--id <key>] [--from <label>] [--program] [--now] [--wait] [<text...>|-]",
    "enter a whole turn into the seat's box without clobbering drafts or dialogs; --program says a program wrote it, not a person; --now jumps ahead of the running turn; --wait blocks until the box takes the turn; without --wait it returns once the message is accepted, which is not yet read; a message seatd cannot tell was read is exit 6, with its text and the command that sends it again",
  ],
  [
    "pending <seat>",
    "list queued, held, entering and returned messages on the seat's turn inbox; not send-message's messages, and not text sitting in the box",
  ],
  [
    "status <seat> <id>",
    "show how one message stands or ended: every answer seatd gave for it, read from the daemon's store, also after the seat ended; exit 3 for an id seatd does not hold, exit 6 for one it cannot tell was read",
  ],
  [
    "cancel <seat> <id>",
    "take a waiting message back and report whether its words left none, box or dropped",
  ],
  ["now <seat> <id>", "promote a waiting message ahead of the seat's running turn"],
  [
    "stop <seat>",
    "interrupt the seat's running turn through its turn inbox; on an agy pipe seat with no turn running, also stop the person's messages the translator holds that agy has not been given, not those held while a model switch is in progress",
  ],
];

const INBOX_NOTES: readonly string[] = [
  "Every live seat whose harness profile declares an inputBox or pipeInbox opens <root>/inbox/<seat>.sock (mode 0600).",
  "Unlike seatd-send, the turn inbox holds while a draft or dialog is open, pastes below fold limits, and reports exact receipts.",
];

export { INBOX_ACTIONS, INBOX_NOTES, INBOX_USAGE_LINE };
