/**
 * What every attach writes to the operator's terminal on its way out, ahead of the teardown line. Seat
 * output reaches that terminal as it is, so a seat can leave it in any mode, and the viewport painter
 * itself ends each paint by hiding or showing the cursor. Without this, a detach can hand the person
 * back a shell with a hidden cursor, leaked colours, mouse reports on every click, or an alternate screen
 * that hides the scrollback, or bracketed-paste framing the next reader did not request.
 *
 * It is the legacy's two restores in one string: the scroll region, every mouse mode and the alternate
 * screen (`attach/Cli.kt:57-115`, TERMINAL_RESTORE_ALL), then attributes and a visible cursor
 * (`attach/Attach.kt:236,330`, TRUSTED_TERMINAL_RESTORE), with paste framing disabled as well, and
 * the keyboard modes a program can push: kitty's keyboard protocol and xterm's modifyOtherKeys. The
 * client writes it, so `--safe` never sees it: the sanitizer would drop its other mode switches.
 *
 * One departure, and why. The legacy only ever left an alternate screen it had entered itself, so the
 * cursor its leaving restored was its own. This client enters none, and a terminal that is not in the
 * alternate screen still restores the saved cursor when told to leave it (xterm and VTE do, and tmux
 * copies xterm), which with nothing saved is the top-left corner. Resetting the scroll region moves the
 * cursor there on every terminal. So the sequence saves the cursor first and restores it after both,
 * which keeps it where the seat left it, or where the shell left it when the seat was in an alternate
 * screen. The attributes are reset after that restore, because restoring the cursor restores the
 * attributes saved with it.
 *
 * One limit, under tmux. tmux keeps the cursor this sequence saves apart from the one the alternate
 * screen saves, in one slot for both screens (tmux `input.c` input_save_state, `screen.c`
 * screen_alternate_off). A `--raw` seat left in an alternate screen therefore hands the cursor back
 * where the seat had it, over the shell's screen, and not where the shell had it. The terminal is
 * still put back. The viewport paint never enters an alternate screen, so only `--raw` meets this.
 */

import { MOUSE_MODES_OFF } from "./seat-mouse-modes.policy.ts";

const ESC = "\u001b";
const CSI = `${ESC}[`;

/** DECSC and DECRC: the cursor, with its attributes, saved and put back. */
const CURSOR_SAVE = `${ESC}7`;
const CURSOR_RESTORE = `${ESC}8`;

/** DECSTBM with no margins: scrolling over the whole screen again (`attach/Cli.kt:103-115`). */
const SCROLL_REGION_RESET = `${CSI}r`;

/** Input modes mirrored by viewport paints or left by raw programs must not leak into the shell. */
const INPUT_MODES_RESET = `${CSI}?1;1004l${ESC}>${CSI}20l${CSI}?1007h`;

/**
 * The kitty keyboard protocol's stack popped empty. Claude Code and Codex push it (`CSI > 1 u`) on a
 * terminal that has it, and a terminal left pushed sends Ctrl-A as `CSI 97;5 u`, so neither the shell nor
 * a detach chord gets the keys it expects. A pop larger than the stack empties it and resets its flags.
 * Kitty keeps one stack per screen, so it is popped on the seat's screen and again on the normal one.
 * A terminal without the protocol ignores it, and one that reads it as `CSI u`, the cursor restore, finds
 * the cursor this sequence saved first.
 */
const KEYBOARD_STACK_POP = `${CSI}<99u`;
/** xterm's modifyOtherKeys back to its default, the other way a program changes how keys are sent. */
const MODIFY_OTHER_KEYS_RESET = `${CSI}>4m`;

/** Back to the normal screen, where the person's scrollback is (`attach/Cli.kt:61`). */
const ALTERNATE_SCREEN_EXIT = `${CSI}?1049l`;
/** A viewport paint or raw program may have enabled paste framing during the attach. */
const BRACKETED_PASTE_OFF = `${CSI}?2004l`;

/** Default attributes and a visible cursor (`attach/Attach.kt:330`). */
const ATTRIBUTES_AND_CURSOR = `${CSI}0m${CSI}?25h`;

/**
 * Line state a raw seat can leave behind, which the shell after it would draw with. A synchronized update a detach
 * cut short is ended (a raw paint holds the terminal's drawing behind DECSET 2026 until it ends the update), autowrap
 * goes back on (crossterm turns it off), insert mode off (ncurses `smir`), ASCII into G0 and G0 shifted in (ncurses
 * box drawing designates DEC line drawing, which turns `q` into a line), and the terminal's own cursor shape comes
 * back (an editor's insert bar). It comes after the cursor restore, because DECRC brings back the character sets the
 * save took, which were the seat's.
 */
const LINE_STATE_RESET = `${CSI}?2026l${CSI}?7h${CSI}4l${ESC}(B\u000f${CSI}0 q`;

export const TERMINAL_RESTORE: string =
  CURSOR_SAVE +
  SCROLL_REGION_RESET +
  MOUSE_MODES_OFF +
  INPUT_MODES_RESET +
  MODIFY_OTHER_KEYS_RESET +
  KEYBOARD_STACK_POP +
  ALTERNATE_SCREEN_EXIT +
  KEYBOARD_STACK_POP +
  CURSOR_RESTORE +
  BRACKETED_PASTE_OFF +
  LINE_STATE_RESET +
  ATTRIBUTES_AND_CURSOR;
