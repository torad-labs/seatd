# Busy Claude Code screens with a question's words on them

Three screens of one Claude Code 2.1.347 seat on December 15, 2026, each read while the seat was working: its
spinner line and the `esc to interrupt` footer show. seatd's status called each of them `waiting`, because the
words of Claude Code's question footer, `Enter to confirm`, were somewhere on the screen. A caller that trusts
`waiting` (an orchestrator's worker monitor) then reported the working seat as stopped at a question.

- `code-on-screen.txt`: source code the agent printed holds `/Enter to confirm|Esc to cancel/u`.
- `quoted-message.txt`: a message sent to the seat quotes those words.
- `test-diff.txt`: a test diff the agent printed. The words stood in rows above these, out of the part kept.

Each file is the last 600 characters of the screen, as the monitor kept them, so its first row is cut. The seat's
name is a neutral one of the same length, and private text is replaced by neutral text of the same width; the
rows a program draws (spinner, token count, input box, footer) and the question's words are as they were.

`apps/feature-daemon/src/composition/busy-screens.integration.test.ts` reads each through the shipped Claude profile.
