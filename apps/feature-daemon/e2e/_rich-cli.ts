import { SEATD_ENTRY } from "./_cli.ts";
import { makeFolders, newScratchFolder, removeFolder } from "./_scratch-folder.ts";

/*
 * What the rich-cli tests run on: the candidate `seatd` entry run as a program, in a pipe and on a real PTY,
 * against a private daemon booted from this checkout's source in a fresh folder under /tmp. Nothing here reaches
 * the fleet's daemon, its root or its seats: every root is new, and the CLI's environment carries only what a
 * person's shell would give it, with no token or root of the caller's.
 */

const REPOSITORY = Bun.fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/u, "");
const DAEMON_ENTRY = `${REPOSITORY}/apps/feature-daemon/src/main.ts`;
const RUN_TIMEOUT_MS = 20_000;
/** Long enough for a wait's spinner to turn, and well inside a run's time. */
const DRAFT_WAIT_MS = 1500;
const BOOT_TIMEOUT_MS = 15_000;
const POLL_MS = 100;
/** How long a PTY is read after its program ends, for the last bytes to arrive. */
const SETTLE_MS = 150;
const DEFAULT_GRID = { cols: 100, rows: 50 };
const LAST_NEWLINE = /\n$/u;
/**
 * A line end as a terminal writes it: the newline the program wrote, with the carriage return the terminal puts
 * before it. macOS writes that carriage return twice when the newline is the byte its 1024-byte output queue has no
 * room for (a plain program whose newline is byte 1023 of one write gets `\r\r\n` back every time, and none at 1022
 * or 1024), so where a program's writes happen to fall decides it, and the text is the same either way.
 */
const TERMINAL_LINE_END = /\r+\n/gu;
const ESC = "\u001b";
/** The seat cap counts every seat scope of the user, the fleet's and other tests' too, so a private daemon takes the most it may. */
const MAX_SEATS = "256";
/** Variables of the caller's that would point the daemon at another root, token or service manager. */
const FOREIGN_VARIABLES = new Set(["CODEX_HOME", "CLAUDE_CONFIG_DIR", "NOTIFY_SOCKET", "INVOCATION_ID"]);

/** Environment variables from `NAME=value` words, so a test spells them as a shell does. */
function envOf(...assignments: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    assignments.map((assignment) => {
      const at = assignment.indexOf("=");
      return [assignment.slice(0, at), assignment.slice(at + 1)];
    }),
  );
}

/** The daemon's environment: this process's, less anything that names another root, token or service. */
function daemonEnv(home: string, root: string): Record<string, string> {
  const kept = Object.entries(Bun.env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined &&
      !entry[0].startsWith("SEATD_") &&
      !entry[0].startsWith("TORAD_") &&
      !FOREIGN_VARIABLES.has(entry[0]),
  );
  return {
    ...Object.fromEntries(kept),
    ...envOf(
      `HOME=${home}`,
      `SEATD_ROOT=${root}`,
      "SEATD_TERMINAL_HOLDER=off",
      `SEATD_MAX_SEATS=${MAX_SEATS}`,
      // A plain program's whole screen is its input, so a message to one waits out this window on the real clock.
      `SEATD_DRAFT_WAIT_WINDOW_MS=${DRAFT_WAIT_MS}`,
    ),
  };
}

/** What a person's shell gives the CLI: a UTF-8 locale and a color terminal, and the private root. */
function cliEnv(input: {
  readonly home: string;
  readonly root: string;
  readonly extra: Readonly<Record<string, string>>;
}): Record<string, string> {
  return {
    ...envOf(
      `PATH=${Bun.env.PATH ?? "/usr/bin:/bin"}`,
      `HOME=${input.home}`,
      `SEATD_ROOT=${input.root}`,
      "LANG=C.UTF-8",
      "TERM=xterm-256color",
    ),
    ...input.extra,
  };
}

async function pipeRun(
  argv: readonly string[],
  env: Record<string, string>,
  input: string,
): Promise<RichRun> {
  const child = Bun.spawn([...argv], { env, stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), RUN_TIMEOUT_MS);
  try {
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, out, err, raw: out };
  } finally {
    clearTimeout(timer);
  }
}

/** The shell line that runs the program on the PTY, its standard error to the file unless it goes there too. */
function ptyScript(shape: PtyShape): 'f=$1; shift; exec "$@"' | 'f=$1; shift; exec "$@" 2>"$f"' {
  if (shape.isErrOnTerminal === true) {
    return 'f=$1; shift; exec "$@"';
  }
  return 'f=$1; shift; exec "$@" 2>"$f"';
}

async function readIfThere(path: string): Promise<string> {
  if (await Bun.file(path).exists()) {
    return await Bun.file(path).text();
  }
  return "";
}

async function ptyRun(
  argv: readonly string[],
  env: Record<string, string>,
  shape: PtyShape,
): Promise<RichRun> {
  const dir = await newScratchFolder("rich-cli-pty-");
  const errFile = `${dir}/stderr`;
  const decoder = new TextDecoder();
  let raw = "";
  try {
    const child = Bun.spawn(["/bin/sh", "-c", ptyScript(shape), "sh", errFile, ...argv], {
      env,
      terminal: {
        cols: shape.cols ?? DEFAULT_GRID.cols,
        rows: shape.rows ?? DEFAULT_GRID.rows,
        data: (terminal: Bun.Terminal, bytes: Uint8Array): void => {
          raw += decoder.decode(bytes, { stream: true });
          shape.onData?.(raw, terminal);
        },
      },
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), shape.timeoutMs ?? RUN_TIMEOUT_MS);
    const code = await child.exited;
    clearTimeout(timer);
    await Bun.sleep(SETTLE_MS);
    child.terminal?.close();
    raw += decoder.decode();
    return { code, out: raw.replaceAll(TERMINAL_LINE_END, "\n"), err: await readIfThere(errFile), raw };
  } finally {
    await removeFolder(dir);
  }
}

/** Stops the daemon, by SIGKILL when SIGTERM is not enough, and removes its folder. */
async function closeDaemon(daemon: Bun.Subprocess, dir: string): Promise<void> {
  if (daemon.exitCode === null) {
    daemon.kill("SIGTERM");
    await Promise.race([daemon.exited, Bun.sleep(BOOT_TIMEOUT_MS)]);
    daemon.kill("SIGKILL");
  }
  await removeFolder(dir);
}

/** The result of a `--json` run, which must have succeeded. */
function resultOf(run: RichRun, args: readonly string[]): Record<string, unknown> {
  const reply = JSON.parse(run.out.trim().split("\n").at(-1) ?? "null");
  if (run.code !== 0 || reply?.ok !== true) {
    throw new Error(`seatd ${args.join(" ")} --json failed (${run.code}): ${run.out} ${run.err}`);
  }
  return reply.result;
}

/** What one run printed and how it ended. A PTY's line ends are read as LF in `out`. */
export interface RichRun {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  /** Standard output exactly as it arrived. */
  readonly raw: string;
}

/** How a PTY run is sized and fed. */
export interface PtyShape {
  readonly cols?: number;
  readonly rows?: number;
  /** Standard error goes to the PTY too, as in a person's terminal. */
  readonly isErrOnTerminal?: boolean;
  /** All output so far, so a test can respond to text split over several reads. */
  onData?(output: string, terminal: Bun.Terminal): void;
  readonly timeoutMs?: number;
  /** More environment for the program. */
  readonly env?: Readonly<Record<string, string>>;
}

/** How a pipe run is fed: more environment, and what it reads on standard input. */
export interface PipeShape {
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: string;
}

export interface RichWorld {
  readonly dir: string;
  readonly root: string;
  readonly work: string;
  /** `seatd <args>` in a pipe. */
  pipe(args: readonly string[], shape?: PipeShape): Promise<RichRun>;
  /** `seatd <args>` on a PTY, standard error to a file unless the shape puts it on the terminal. */
  pty(args: readonly string[], shape?: PtyShape): Promise<RichRun>;
  /** The result of `seatd <args> --json`, which must succeed. */
  json(args: readonly string[], input?: string): Promise<Record<string, unknown>>;
  /** Spawns a seat that runs `sh -c script`, with more spawn options when given. */
  spawnSh(seat: string, script: string, options?: { readonly [field: string]: unknown }): Promise<void>;
  close(): Promise<void>;
}

/** The candidate `seatd` in a pipe and on a PTY, as a person's shell runs it against the private root. */
export function cliOn(input: {
  readonly home: string;
  readonly root: string;
}): Pick<RichWorld, "pipe" | "pty"> {
  const { home, root } = input;
  return {
    pipe: (args: readonly string[], shape: PipeShape = {}): Promise<RichRun> =>
      pipeRun(
        [process.execPath, SEATD_ENTRY, ...args],
        cliEnv({ home, root, extra: shape.env ?? {} }),
        shape.input ?? "",
      ),
    pty: (args: readonly string[], shape: PtyShape = {}): Promise<RichRun> =>
      ptyRun([process.execPath, SEATD_ENTRY, ...args], cliEnv({ home, root, extra: shape.env ?? {} }), shape),
  };
}

/**
 * Boots a private daemon in a fresh folder under /tmp and waits until it answers. `daemonEnv` sets more of the
 * daemon's own environment, such as a seat cap of one.
 */
export async function richWorld(
  boot: { readonly daemonEnv?: Readonly<Record<string, string>> } = {},
): Promise<RichWorld> {
  const dir = await newScratchFolder("rich-cli-e2e-");
  const root = `${dir}/root`;
  const home = `${dir}/home`;
  const work = `${dir}/work`;
  await Promise.all([makeFolders([root], "700"), makeFolders([home, work])]);
  const daemon = Bun.spawn([process.execPath, DAEMON_ENTRY], {
    env: { ...daemonEnv(home, root), ...boot.daemonEnv },
    stdin: "ignore",
    stdout: "ignore",
    stderr: Bun.file(`${dir}/daemon.log`),
  });
  const { pipe, pty } = cliOn({ home, root });
  const json = async (args: readonly string[], input = ""): Promise<Record<string, unknown>> =>
    resultOf(await pipe([...args, "--json"], { input }), args);
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while ((await pipe(["whoami", "--json"])).code !== 0) {
    if (daemon.exitCode !== null || Date.now() > deadline) {
      const log = await readIfThere(`${dir}/daemon.log`);
      await closeDaemon(daemon, dir);
      throw new Error(`the private daemon did not answer: ${log}`);
    }
    await Bun.sleep(POLL_MS);
  }
  return {
    dir,
    root,
    work,
    pipe,
    pty,
    json,
    spawnSh: async (
      seat: string,
      script: string,
      options: Readonly<Record<string, unknown>> = {},
    ): Promise<void> => {
      await json(
        ["spawn"],
        JSON.stringify({ seat, provider: "sh", workDir: work, extraArgs: ["-c", script], ...options }),
      );
    },
    close: (): Promise<void> => closeDaemon(daemon, dir),
  };
}

/** The text with every escape sequence removed. */
export function stripEscapes(text: string): string {
  return Bun.stripANSI(text);
}

/** Whether the text holds color or emphasis, as `seatd` draws it with SGR. */
export function hasSgr(text: string): boolean {
  return text.includes(`${ESC}[`) && stripEscapes(text) !== text;
}

/** Whether the text holds any escape character at all. */
export function hasEscape(text: string): boolean {
  return text.includes(ESC);
}

/** The printed lines, the last newline dropped. */
export function linesOf(text: string): string[] {
  return text.replace(LAST_NEWLINE, "").split("\n");
}

/** The terminal cells the widest printed line takes. */
export function widestCells(text: string): number {
  return Math.max(0, ...linesOf(stripEscapes(text)).map((line) => Bun.stringWidth(line)));
}

export { envOf, ptyRun };
