import { RioScreen } from "@seatd/screen-engine";

/*
 * `seatd top` from the candidate source on a pseudo-terminal of its own, read back through the repo's screen engine
 * as a person's terminal would show it, with every byte it wrote kept as it came. The environment is built from
 * nothing but the private root and home a test gives, so no credential or root of the calling seat reaches it.
 */

const SEATD_ENTRY = Bun.fileURLToPath(new URL("../../cli/src/cli/seatd-entry.ts", import.meta.url));
const POLL_MS = 50;
const WAIT_MS = 8000;
const SIZE = { cols: 160, rows: 40 } as const;
/**
 * The pause after each key, so each usually comes in a read of its own as a person's typing does. Nothing waits on it:
 * the view takes the keys of one read in order (top-keys.policy.test.ts), and each test waits for what a key draws.
 */
const KEY_GAP_MS = 30;

/** The program's environment: the private root and home, a terminal and a UTF-8 locale, and nothing else. */
function topEnv(input: { readonly root: string; readonly home: string }): Record<string, string> {
  return Object.fromEntries([
    ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
    ["HOME", input.home],
    ["SEATD_ROOT", input.root],
    ["TERM", "xterm-256color"],
    ["LANG", "C.UTF-8"],
    ["LC_ALL", "C.UTF-8"],
  ]);
}

interface TopPty {
  /** The screen's text, row by row, as the terminal shows it now. */
  rows(): readonly string[];
  text(): string;
  /** Every byte the program wrote, as text. */
  raw(): string;
  isAlternate(): boolean;
  write(keys: string): void;
  resize(size: { readonly cols: number; readonly rows: number }): void;
  /** Waits until the screen shows what `shows` asks for, and answers its text then. */
  until(what: string, shows: (text: string) => boolean, wait?: { readonly ms: number }): Promise<string>;
  /** The exit code once the program ends within `ms`, or undefined while it runs. */
  ended(ms?: number): Promise<number | undefined>;
  closeTerminal(): void;
  close(): Promise<void>;
}

function topPty(input: {
  readonly args: readonly string[];
  readonly root: string;
  readonly home: string;
  readonly cols?: number;
  readonly rows?: number;
}): TopPty {
  const cols = input.cols ?? SIZE.cols;
  const rows = input.rows ?? SIZE.rows;
  const screen = new RioScreen({ cols, rows });
  const decoder = new TextDecoder();
  let raw = "";
  const child = Bun.spawn([process.execPath, SEATD_ENTRY, "top", ...input.args], {
    env: topEnv(input),
    terminal: {
      cols,
      rows,
      data: (terminal: Bun.Terminal, bytes: Uint8Array): void => {
        raw += decoder.decode(bytes, { stream: true });
        screen.feed(bytes);
        const replies = screen.takeReplies();
        if (replies.length > 0 && !terminal.closed) {
          terminal.write(replies);
        }
      },
    },
  });
  const text = (): string => screen.frame();
  const closeTerminal = (): void => {
    const { terminal } = child;
    if (terminal !== undefined && !terminal.closed) {
      terminal.close();
    }
  };
  return driverOf({ child, screen, text, raw: () => raw, closeTerminal });
}

/** What a test does with the running program and the screen it draws on. */
function driverOf(parts: {
  readonly child: Bun.Subprocess;
  readonly screen: RioScreen;
  text(): string;
  raw(): string;
  closeTerminal(): void;
}): TopPty {
  const { child, screen, text, closeTerminal } = parts;
  return {
    rows: (): readonly string[] => text().split("\n"),
    text,
    raw: (): string => parts.raw(),
    isAlternate: (): boolean => screen.mode().isAlternateScreen,
    write: (keys: string): void => {
      child.terminal?.write(keys);
    },
    resize: (size: { readonly cols: number; readonly rows: number }): void => {
      screen.resize(size.cols, size.rows);
      child.terminal?.resize(size.cols, size.rows);
    },
    until: async (
      what: string,
      shows: (screenText: string) => boolean,
      wait = { ms: WAIT_MS },
    ): Promise<string> => {
      const deadline = Date.now() + wait.ms;
      while (!shows(text())) {
        if (Date.now() > deadline || child.exitCode !== null) {
          throw new Error(`the screen never showed ${what} (exit ${child.exitCode}):\n${text()}`);
        }
        await Bun.sleep(POLL_MS);
      }
      return text();
    },
    ended: async (ms = WAIT_MS): Promise<number | undefined> => {
      const timedOut = Bun.sleep(ms).then((): undefined => undefined);
      return await Promise.race([child.exited, timedOut]);
    },
    closeTerminal,
    close: async (): Promise<void> => {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
      }
      await child.exited;
      closeTerminal();
      screen[Symbol.dispose]();
    },
  };
}

/** The first row of the screen that shows `needle`, or -1 where none does. */
function rowOf(pty: TopPty, needle: string): number {
  return pty.rows().findIndex((row) => row.includes(needle));
}

/** The first row of the screen that shows `needle`, or nothing where none does. */
function lineOf(pty: TopPty, needle: string): string {
  return pty.rows().find((row) => row.includes(needle)) ?? "";
}

/** Types each key in turn, as a person would, with a pause after each. */
async function press(pty: TopPty, ...keys: readonly string[]): Promise<void> {
  for (const key of keys) {
    pty.write(key);
    await Bun.sleep(KEY_GAP_MS);
  }
}

export type { TopPty };
export { lineOf, press, rowOf, topPty };
