import { createProcessEndAdapter } from "../adapters/process-end/process-end.adapter.ts";
import type { TtyPort } from "../adapters/tty/tty.adapter.ts";
import type { Output } from "../cli/cli-environment.types.ts";
import { installTerminalGuard } from "../commands/attach.handler.ts";
import { detailOf } from "../session/attach-end.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { paint } from "../style/paint.policy.ts";
import type { Block } from "../style/rich-line.types.ts";
import type { TopSize } from "./top-frame.types.ts";

/*
 * The terminal `seatd top` draws on: the alternate screen in raw mode with the cursor hidden while the view is open,
 * each drawing written over the last from the top-left corner. Closing it leaves the alternate screen the view
 * entered, which puts the cursor back where the shell had it, and the terminal guard attach and the workspace view
 * install puts the terminal back as well when the process ends some way nothing planned, or an error nothing caught.
 */

const CSI = "\u001b[";
/** The alternate screen, cleared, with the cursor hidden at its top-left corner. */
const OPEN = `${CSI}?1049h${CSI}?25l${CSI}H${CSI}2J`;
/** Attributes reset, the cursor shown, and back to the screen the person had. */
const CLOSE = `${CSI}0m${CSI}?25h${CSI}?1049l`;
const HOME = `${CSI}H`;
const ERASE_LINE_END = `${CSI}K`;
const ERASE_BELOW = `${CSI}J`;
/** The size taken where the terminal cannot say its own. */
const FALLBACK_SIZE: TopSize = { cols: 80, rows: 24 };
const TERMINAL_GONE_CODES: ReadonlySet<string> = new Set([
  "EBADF",
  "ENOTTY",
  "EIO",
  "EPIPE",
  "ENXIO",
  "ENODEV",
  "ECONNRESET",
  "ERR_STREAM_DESTROYED",
]);
const TERMINAL_GONE_PREFIX = /^(?:EPIPE|EIO|EBADF|ENOTTY|ENXIO|ENODEV|ECONNRESET)\b/u;

function isTerminalGoneError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return TERMINAL_GONE_CODES.has(error.code);
  }
  return error instanceof Error && TERMINAL_GONE_PREFIX.test(error.message);
}

interface TopScreen {
  /** Raw mode, the alternate screen and the hidden cursor. */
  open(): void;
  /** Back to the person's screen, cursor and terminal mode. */
  close(): void;
  /** Writes the block over the last drawing, each line cut to the width and painted as `look` says. */
  draw(block: Block, look: Look): void;
  size(): Promise<TopSize>;
  /** Takes the guard off, once the screen is closed. */
  release(): void;
}

function createTopScreen(tty: TtyPort, output: Output): TopScreen {
  let isOpen = false;
  const close = (): void => {
    if (!isOpen) {
      return;
    }
    isOpen = false;
    try {
      tty.exitRawMode();
    } catch (error: unknown) {
      if (!isTerminalGoneError(error)) {
        output.err(`top: failed to exit raw mode: ${detailOf(error)}`);
      }
    }
    try {
      tty.writeBeforeExit(CLOSE);
    } catch (error: unknown) {
      if (!isTerminalGoneError(error)) {
        output.err(`top: failed to restore terminal screen: ${detailOf(error)}`);
      }
    }
  };
  const release = installTerminalGuard({ seat: "top", tty, output, processEnd: createProcessEndAdapter() });
  return {
    open: (): void => {
      tty.enterRawMode();
      tty.writeSegment(OPEN);
      isOpen = true;
    },
    close,
    draw: (block: Block, look: Look): void => {
      const lines = block.map((line) => `${paint(line, look)}${ERASE_LINE_END}`);
      tty.writeSegment(`${HOME}${lines.join("\r\n")}${ERASE_BELOW}`);
    },
    size: async (): Promise<TopSize> => (await tty.getDimensions()) ?? FALLBACK_SIZE,
    release,
  };
}

export type { TopScreen };
export { createTopScreen };
