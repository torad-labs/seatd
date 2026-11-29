# Idle composers on live seats

Screens of seats at rest, read with `seatd readStyledScreen` (the styled text, so dim and inverse cells survive)
and `seatd readScreen`, read-only: nothing was typed into any seat. Each `.ansi` file is the bottom rows of one
screen, from `firstRow` to the end, rows joined by `\n`. `capture-metadata.json` records the seat, the program,
the screen's columns, the rows kept and what each shows. The history above each composer is neutral filler text
of the same display width as the history it replaces, and seat and folder names are neutral examples of the
same length, so every dim, inverse and rule cell stands where the program drew it.

They hold what an idle composer has above it in ordinary use: tool output, an API error, an interruption, a Working row,
Codex 0.170.0's status rows. Claude Code 2.1.328 draws its own cursor as an inverse cell: over the first glyph of a dim
suggestion such as `Once fixed, resend your message`, which it shows after an API error, and as an inverse blank in an
empty prompt. The permission dialog frame shows no input box at all.

Three are idle prompts at 39 columns, a narrow window width, where the seat's name crowds Claude Code's top rule:
it keeps two rule glyphs before the name, or none, cutting the name with `…`, so the rule starts with a space.
Two are seats the host had frozen (their scope's `cgroup.freeze` was 1) when a viewer resized them: the PTY and
seatd's screen agree on the new size, but the program has not drawn since, so its last drawing stands, cut at its
old width and with the rows under its prompt gone. They show no whole box and must never read empty.

`apps/feature-daemon/src/composition/idle-composers.integration.test.ts` draws each on the real screen engine and reads
it through the shipped profiles, and runs the closed loop over it.
