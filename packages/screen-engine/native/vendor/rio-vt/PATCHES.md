# seatd's patches to rio-vt 0.5.28

This is the crates.io rio-vt 0.5.28 source with six seatd patches, wired in through
`[patch.crates-io]` in `../../Cargo.toml`. Reapply these edits when the rio-vt version moves.

**Overline (SGR 53/55).** rio-vt's SGR table has no 53/55, so the attribute the legacy screen
preserves (`legacy/src/jsMain/kotlin/ai/torad/fleet/seatd/screen/Viewport.kt` at commit `7bbbbca`) could not reach a
cell. The patch teaches the real parser, so overline applies at the SGR execution point, including
inside synchronized updates and their deadline flush, and extended-color operands are never mistaken
for attributes:

- `src/crosswords/style.rs`: `StyleFlags::OVERLINE = 1 << 13` (the first free bit).
- `src/crosswords/attr.rs`: `Attr::Overline` and `Attr::CancelOverline`.
- `src/performer/handler.rs` (`attrs_from_sgr_parameters`): `[53] => Attr::Overline`,
  `[55] => Attr::CancelOverline`.
- `src/crosswords/mod.rs` (`terminal_attribute`): the two arms insert/remove the flag on the
  template style. `Attr::Reset` already restores `Style::default()`, so SGR 0 clears it.

Each edit is marked with a `seatd patch` comment at the site.

**Alternate scroll starts off.** rio-vt turns mode 1007 on by default, as a terminal window would. A
headless screen generates no input, so the mode serves only to say what the program asked for: the
attach mirrors it onto the person's terminal, and a wheel step becomes an arrow there only when the
program turned alternate scroll on itself.

- `src/crosswords/mod.rs`: `Mode::default()` and `Crosswords::new` leave out `Mode::ALTERNATE_SCROLL`,
  so a full reset (RIS) turns it off again too.

**urxvt mouse coordinates (1015).** rio-vt ignores mode 1015, so a program that asked for urxvt
reports before an attach began had them lost from the attach's input-mode checkpoint.

- `src/crosswords/mod.rs`: `Mode::URXVT_MOUSE = 1 << 25` (the first free bit); `set_private_mode` and
  `unset_private_mode` handle `PrivateMode::Unknown(1015)`, setting it clears UTF-8 and SGR, and setting
  either of those clears it, so the three encodings are one choice as in xterm; `report_private_mode`
  answers it.

**Checkpoint state.** Read-only accessors let seatd distinguish complete terminal input from an
unfinished character or escape sequence and redraw the primary grid when the alternate grid is visible.

- `src/performer/parser/mod.rs` and `src/performer/handler.rs`: expose pending input state, including
  the bytes of an incomplete UTF-8 character.
- `src/crosswords/mod.rs`: expose the inactive grid, scroll region, active character set and whether
  tab stops are still at their defaults.

**Headless resource bounds and graphics exclusion.** `seatd-daemon` parses untrusted terminal output
headlessly with no GPU or window, so graphics protocols and unbounded string accumulators are disabled
or bounded:

- `src/crosswords/mod.rs`: `kitty_chunking_state_mut` returns `None` (preventing Kitty graphics `t=f`/`t=t`/`t=s`
  host file/SHM access, `S=` chunk reservations, and zlib decompression) and `sixel_graphic_start` is a no-op;
  `MAX_ZEROWIDTH_PER_CELL = 16` caps combining marks per cell in `attach_to_prev_cell` and `try_cluster_append`;
  `MAX_TITLE_BYTES = 4096` and `TITLE_STACK_MAX_DEPTH = 16` bound window titles; `set_user_var` is bounded to
  64 entries (`<= 256` name bytes, `<= 4096` value bytes) and cleared on `reset_state`.
  The answers say so, so a program prints its text form: `identify_terminal` leaves out `4` (sixel), and
  `graphics_attribute` (`CSI ? Pi ; Pa S`) answers every item with status 1, an item it does not have.
- `src/performer/parser/mod.rs`: `OscBuffer` caps accumulation at `MAX_OSC_BYTES = 65_536`.
- `src/performer/handler.rs`: the upstream `apc_start`, `apc_put`, `apc_put_slice` and `apc_end` of `Performer` are
  deleted, so `Perform`'s empty defaults drop every APC payload; `XtgettcapState::buffer` is capped at
  16,384 bytes; `get_termcap_capability` knows no `sixel`, `iterm2`, `TK` or `kitty`.

**Explicit synchronized update end.** In `src/performer/handler.rs`, `Processor::take_sync_end` lets
a caller segment a completed update before parsing it. Only an unexpired, bounded update at the last
byte of its end marker transfers the existing buffer. The caller feeds the returned bytes once.
