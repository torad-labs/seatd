# Screen corpus

Six recorded PTY sessions at 80 by 24, and the screens @xterm/headless showed while they played. The screen engine's
integration test (`packages/screen-engine/src/rio-screen-corpus.integration.test.ts`) feeds each recording through the real
engine and compares its screen after every chunk with the frozen one.

| Recording | Chunks | What it is |
|---|---|---|
| `claude-typing` | 633 | Claude Code, keys typed into its input box and erased, never submitted |
| `claude-startup` | 10 | Claude Code's folder trust prompt |
| `codex-startup` | 29 | Codex's folder trust prompt |
| `codex-typing` | 18 | Codex's update available prompt |
| `htop` | 130 | htop repainting until it is terminated |
| `bulk-color` | 5,582 | bulk colored output: a recursive listing of `/usr/share/doc` |

## Files

- `<name>.json` is the recording: the raw chunks the PTY delivered, in order, each base64, in one JSON array. The
  format is `packages/screen-engine/src/recording.ts`. `scripts/freeze-corpus.ts` records a new one from a live command.
- `frames/<name>.json` is xterm's answer for that recording: `cols`, `rows`, `scrollback`, and `frames`, the viewport
  after each chunk. Each row is trimmed of trailing whitespace, rows are joined by `\n`, and a final `\n` follows, which
  is the shape of the engine's `frame()`.

## Frozen, never regenerated

The frames were produced once, on 2026-10-17, by a one-off script run from the screen-engine spike, the last place
`@xterm/headless` 6.0.0 was installed. Its terminal was 80 by 24 with 1,000 lines of scrollback, and the rows are the
viewport (from the buffer's `baseY`), not the top of the buffer. The same script fed rio-vt the same chunks and found
no row that differs once trailing whitespace is trimmed, in 6,402 chunks. Account and project folder names in the
recordings are neutral examples, substituted at the same width in the raw chunks and the frozen frames alike, so
every screen the test compares is the one xterm showed.

No npm runtime package enters the port, so there is no way to regenerate them, and none is wanted: they are the
reference the engine is held to. A new recording has no frames file until someone freezes an answer for it, and the
test only walks recordings that have one.

## Why trailing whitespace is trimmed

The engine trims every row's trailing spaces, as tmux's `capture-pane -p` does. xterm's `translateToString(true)` keeps
spaces a program wrote explicitly, so its rows sometimes end in a space. That is the only way the two ever differed.
