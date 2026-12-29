/** What each exit code of `seatd` means, in the words help prints. */
export const EXIT_CODE_MEANINGS: readonly (readonly [code: string, meaning: string])[] = [
  ["0", "ok"],
  ["2", "bad invocation"],
  ["3", "unknown seat or message"],
  ["4", "refused, daemon unreachable, or a recover where any seat failed"],
  [
    "5",
    "the outcome waited for did not come: a message failed, was unverifiable or did not settle (send-message --wait, fleet dispatch), a seat did not reach the states before --timeout (wait), or a draft was not submitted or not found (submit-draft)",
  ],
  [
    "6",
    "an inbox message may not have been read: seatd handed it over and cannot tell whether the seat's program read it (inbox send, inbox status); the message names the command that sends it again under a new id",
  ],
];
