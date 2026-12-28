# agy's terminal screens

Screens of the Antigravity CLI (`agy`) 1.6.4 at 80 columns, recorded on December 28, 2026 with `seatd read-screen` from
throwaway seats of a daemon that ran apart from the one in use. Names, folders and conversation titles are neutral
examples of the same width; every row agy draws is as it was. Blank rows at the end are left out.

- `idle`, `idle-task`, `working`, `working-queued`, `working-task`: the empty box at rest and while a turn runs, alone,
  with a background task's row under the box, and with a message queued behind the turn. A menu or a question takes that
  row's place.
- `draft*`, `working-draft`, `shell-mode`, `interrupted`: the box holds something. `draft-scrolled` counts the rows hidden
  above in its first row, `draft-folded` shows a long paste as a marker, `draft-completing` lists files under the box,
  `shell-mode` has `!` for a prompt, and after a stop `interrupted` shows a queued message that agy moved back to the box.
- `permission*`, `question*`, `folder-trust`: a question in the box's place. A past message above it stands under a shorter
  rule with the box's own prompt, so it can look like a box.
- `help`, `menu-*`: a menu under an empty box. `menu-usage-cut` is 12 rows high, so its key hints are cut off.
- `list-focused`, `list-beside`: the list of conversations above the chat, with the keyboard in the list or in the chat.

What agy does with keys, measured on the same seats and followed by `_agy-box-program.ts`: a paste over 1,000 characters or
about 15 lines folds into a marker that counts its characters or lines; a paste loses its trailing newlines, so a message
is never cut into pieces; Enter after a word that agy completes (`@READ`) takes the completion, and after a backslash adds
a line, so a space is pasted after each message; Escape stops a running turn and leaves a draft in the box, and at rest it
offers to rewind.

`apps/daemon/e2e/agy-terminal.e2e.test.ts` shows each to a daemon that has the shipped profile.
