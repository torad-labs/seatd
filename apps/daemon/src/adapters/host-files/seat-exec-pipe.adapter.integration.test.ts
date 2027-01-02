import { existsSync, writeFileSync } from "node:fs";
import { describe, expect, test } from "@seatd/host/_seated-tests";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { SeatExecPipe, TerminalCommand } from "#features/seats/seat-exec-pipe.port.ts";
import { temporaryFolders } from "./_temp-folders.ts";
import { createSeatExecPipe } from "./seat-exec-pipe.adapter.ts";

/*
 * The pipe a terminal seat's program starts through. Started on a terminal, the launch it gives must be the program:
 * what the daemon knows of a seat by its process (its pid, its exit, its terminal) is then the program's, as when it
 * started by itself. An installed pipe older than the daemon must not keep any seat from starting.
 */

const newFolder = temporaryFolders("/tmp/seatd-seat-pipe-");
const EXIT_CHOSEN = 7;
const RUNNABLE = 0o755;
const WAIT_MS = 4000;
const POLL_MS = 10;
const SEARCH_PATH = "/usr/bin:/bin";
const SAYS_ITS_PROCESS =
  'echo "pid=$$ group=$(ps -o pgid= -p $$ | tr -d " ") front=$(ps -o tpgid= -p $$ | tr -d " ") options=[$BUN_OPTIONS]"';
const SAYS_ITS_OPTIONS = 'echo "started [$BUN_OPTIONS]"';
const OLD_PIPE = [
  "#!/bin/sh",
  'if [ "$1" = --help ]; then echo "usage: seatd-pipe --terminal -- COMMAND [ARGUMENT ...]"; exit 0; fi',
  'echo "the old pipe ran"',
  "exit 3",
  "",
].join("\n");
/** A pipe that takes `--exec` and, unlike seatd's, says what it was given and gives nothing back. */
const NEW_PIPE = [
  "#!/bin/sh",
  'if [ "$1" = --help ]; then echo "usage: seatd-pipe --exec [--set NAME=VALUE]... -- COMMAND [ARGUMENT ...]"; exit 0; fi',
  'echo "pipe got: $*"',
  'while [ "$1" != -- ]; do shift; done',
  "shift",
  'exec "$@"',
  "",
].join("\n");

/** A program that says what `BUN_OPTIONS` it got, with `BUN_OPTIONS` set to `options` when there are some. */
function programOf(options?: string): TerminalCommand {
  const env: [string, string][] = [["PATH", SEARCH_PATH]];
  if (options !== undefined) {
    env.push(["BUN_OPTIONS", options]);
  }
  return { argv: ["/bin/sh", "-c", SAYS_ITS_OPTIONS], env: Object.fromEntries(env) };
}

/** A pipe whose launcher is the one the environment names, as `SEATD_MANAGED_LAUNCHER` names a daemon's. */
function namedPipe(path: string): { readonly pipe: SeatExecPipe; warnings(): readonly string[] } {
  const logger = createMemoryLogger();
  const env = Object.fromEntries([[SEATD_VARIABLE.managedLauncher.current, path]]);
  return {
    pipe: createSeatExecPipe({ execPath: "/nowhere/seatd", env, logger }),
    warnings: () => logger.lines().map((line) => `${line.message}: ${String(line.fields?.reason)}`),
  };
}

interface Ran {
  readonly pid: number;
  readonly code: number | null;
  readonly said: string;
}

/** Starts `command` on a terminal of its own, as the holder starts a seat's, and answers what it said and its end. */
async function onTerminal(command: TerminalCommand, cwd = "/"): Promise<Ran> {
  const chunks: Uint8Array[] = [];
  const child = Bun.spawn([...command.argv], {
    cwd,
    env: { ...command.env },
    terminal: {
      cols: 160,
      rows: 24,
      data: (_terminal: Bun.Terminal, chunk: Uint8Array): number => chunks.push(chunk),
    },
  });
  const said = (): string => new TextDecoder().decode(Bun.concatArrayBuffers(chunks));
  await child.exited;
  // The terminal's last output can be read after the process's end is.
  for (let waited = 0; !said().endsWith("\n") && waited < WAIT_MS; waited += POLL_MS) {
    await Bun.sleep(POLL_MS);
  }
  child.terminal?.close();
  return { pid: child.pid, code: child.exitCode, said: said() };
}

describe("this build's pipe", () => {
  const pipe = createSeatExecPipe({ execPath: process.execPath, env: {}, logger: createMemoryLogger() });

  test("becomes the program on the seat's terminal: its process, its terminal's front group and its exit", async () => {
    const launch = await pipe.launch({
      argv: ["/bin/sh", "-c", `${SAYS_ITS_PROCESS}; exit ${EXIT_CHOSEN}`],
      env: Object.fromEntries([
        ["PATH", SEARCH_PATH],
        // Had the pipe started with it, Bun would have printed its version and never started the program.
        ["BUN_OPTIONS", "--version"],
      ]),
    });
    const ran = await onTerminal(launch);

    const pid = String(ran.pid);
    expect(ran.said).toBe(`pid=${pid} group=${pid} front=${pid} options=[--version]\r\n`);
    expect(ran.code).toBe(EXIT_CHOSEN);
  });

  test("starts in a seat's folder whose own Bun config would stop Bun from starting", async () => {
    const folder = newFolder();
    writeFileSync(`${folder}/bunfig.toml`, 'preload = ["./missing.ts"]\n[[[not toml\n');
    writeFileSync(`${folder}/.env`, "SEATD_FOLDER_SECRET=leaked\n");
    const launch = await pipe.launch({
      argv: ["/bin/sh", "-c", 'echo "started [$SEATD_FOLDER_SECRET]"'],
      env: Object.fromEntries([["PATH", SEARCH_PATH]]),
    });

    const ran = await onTerminal(launch, folder);

    // Neither the folder's config nor its .env reached the pipe, nor through it the program.
    expect(ran.said).toBe("started []\r\n");
    expect(ran.code).toBe(0);
  });
});

describe("an installed pipe", () => {
  test("from before --exec is not used: each seat's program starts by itself, and the daemon says why once", async () => {
    const path = `${newFolder()}/seatd-pipe`;
    writeFileSync(path, OLD_PIPE, { mode: RUNNABLE });
    const { pipe, warnings } = namedPipe(path);

    const launches = await Promise.all([pipe.launch(programOf("--smol")), pipe.launch(programOf())]);
    const runs = await Promise.all(launches.map((launch) => onTerminal(launch)));

    expect(runs.map((ran) => ran.said)).toEqual(["started [--smol]\r\n", "started []\r\n"]);
    expect(runs.map((ran) => ran.code)).toEqual([0, 0]);
    expect(warnings()).toEqual([
      `terminal seats start their programs without the pipe: ${path} is from before terminal seats started through it`,
    ]);
  });

  test("once replaced by one that takes --exec, starts the next seat's program, with what Bun reads set apart", async () => {
    const path = `${newFolder()}/seatd-pipe`;
    writeFileSync(path, OLD_PIPE, { mode: RUNNABLE });
    const { pipe, warnings } = namedPipe(path);
    const before = await onTerminal(await pipe.launch(programOf("--smol")));

    writeFileSync(path, NEW_PIPE, { mode: RUNNABLE });
    const after = await onTerminal(await pipe.launch(programOf("--smol")));

    expect(before.said).toBe("started [--smol]\r\n");
    // This pipe gives nothing back, so the program shows the pipe started without it.
    expect(after.said).toBe(
      `pipe got: --exec --set BUN_OPTIONS=--smol -- /bin/sh -c ${SAYS_ITS_OPTIONS}\r\nstarted []\r\n`,
    );
    expect(warnings()).toHaveLength(1);
  });
});

describe("a named pipe that cannot serve", () => {
  test("that is a script run by env or Bun is neither asked nor used, as it would start with the seat's PATH", async () => {
    const folder = newFolder();
    const path = `${folder}/seatd-pipe`;
    writeFileSync(path, `#!/usr/bin/env sh\necho asked > ${folder}/asked\n`, { mode: RUNNABLE });
    const { pipe, warnings } = namedPipe(path);

    const ran = await onTerminal(await pipe.launch(programOf()));

    expect(ran.said).toBe("started []\r\n");
    expect(existsSync(`${folder}/asked`)).toBe(false);
    expect(warnings()).toEqual([
      `terminal seats start their programs without the pipe: ${path} is a script that /usr/bin/env runs, which would start it with each seat's PATH and folder`,
    ]);
  });

  test("that is not there starts each seat's program by itself, and the daemon says so", async () => {
    const path = `${newFolder()}/seatd-pipe`;
    const { pipe, warnings } = namedPipe(path);

    const ran = await onTerminal(await pipe.launch(programOf()));

    expect(ran.said).toBe("started []\r\n");
    expect(warnings()).toEqual([
      `terminal seats start their programs without the pipe: there is no seatd-pipe at ${path}`,
    ]);
  });
});
