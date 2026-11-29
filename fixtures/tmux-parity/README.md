# tmux capture-pane parity fixtures

Captures from tmux 3.5a, frozen so the screen engine can be replayed against tmux's own rendering:
`scripts/parity.ts` feeds each ANSI capture through the real engine and compares its frame with the plain
capture. Every state below is captured twice:

- `<name>.plain.txt` — `tmux capture-pane -p` (plain text, escape sequences stripped).
- `<name>.ansi.txt`  — `tmux capture-pane -p -e` (ANSI/SGR escape sequences preserved).

The account, host and working folder in the prompts are neutral examples, substituted identically in both
files of each pair so the comparison is untouched.

## States


### `plain-shell-prompt`

A bare, deterministic bash prompt — the minimal-escape baseline every VT100 emulator must render correctly before anything else.

- `plain-shell-prompt.plain.txt`
- `plain-shell-prompt.ansi.txt`
- first rendered line: `tester@example-host:~/Documents/dev/workarea/local-group/local-group-main$ PS1='$ '`

### `ansi-sgr-colors`

16-color and 256-color SGR (Select Graphic Rendition) sequences plus bold/reset — the escape-code class every TUI's color output depends on.

- `ansi-sgr-colors.plain.txt`
- `ansi-sgr-colors.ansi.txt`
- first rendered line: `tester@example-host:~/Documents/dev/workarea/local-group/local-group-main$ printf '\033[`

### `box-drawing-and-cursor`

Unicode box-drawing characters plus a cursor-position (CSI H) escape — the class of sequences a styled input box (claude-code, codex) is built from.

- `box-drawing-and-cursor.plain.txt`
- `box-drawing-and-cursor.ansi.txt`
- first rendered line: `tester@example-host:~/Documents/dev/workarea/local-group/local-group-main$ printf '┌───┐`

### `claude-code-input-box`

The real claude-code (Claude Code CLI) startup screen — its styled ❯ input box and status bar. No input is sent; this is the startup render only (zero API cost / side effects).

- `claude-code-input-box.plain.txt`
- `claude-code-input-box.ansi.txt`

### `codex-tui`

The real OpenAI Codex CLI startup screen — its box-drawn header panel and › input line. No input is sent; this is the startup render only (zero API cost / side effects).

- `codex-tui.plain.txt`
- `codex-tui.ansi.txt`
- first rendered line: `╭─────────────────────────────────────────────────────────╮`
