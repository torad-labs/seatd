import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

/*
 * `seatd-pipe --exec`, started as a seat's terminal starts it: the pipe must become the program, so that what the seat
 * sees of it (its pid, its exit, its signals, its descriptors and its environment) is what it would see of the program
 * started by itself.
 */

const ENTRY = Bun.fileURLToPath(new URL("../../main.ts", import.meta.url));
const SEARCH_PATH = "/usr/bin:/bin";
/** Variable names are upper case, which the naming rule reads as property names, so entries spell them. */
const PATH_ONLY: Readonly<Record<string, string>> = Object.fromEntries([["PATH", SEARCH_PATH]]);
const EXIT_CHOSEN = 7;
const USAGE_EXIT = 2;
const NOT_FOUND_EXIT = 127;
const CANNOT_RUN_EXIT = 126;
const RUNNABLE = 0o755;
const READABLE = 0o644;

const folders: string[] = [];
afterAll(() => {
  for (const folder of folders) {
    rmSync(folder, { recursive: true, force: true });
  }
});

/** A file in a folder of this test file's own. */
function fileOf(name: string, text: string, mode: number): string {
  const folder = mkdtempSync(`${tmpdir()}/seatd-pipe-exec-`);
  folders.push(folder);
  const path = `${folder}/${name}`;
  writeFileSync(path, text, { mode });
  return path;
}

interface Ran {
  readonly pid: number;
  readonly code: number | null;
  readonly signal: Bun.Subprocess["signalCode"];
  readonly out: string;
  readonly err: string;
}

async function ran(
  command: readonly string[],
  env: Readonly<Record<string, string>> = PATH_ONLY,
): Promise<Ran> {
  const child = Bun.spawn([...command], { env: { ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  await child.exited;
  return { pid: child.pid, code: child.exitCode, signal: child.signalCode, out, err };
}

function throughPipe(args: readonly string[], env?: Readonly<Record<string, string>>): Promise<Ran> {
  return ran([process.execPath, "--no-install", "--no-env-file", ENTRY, "--exec", ...args], env);
}

describe("seatd-pipe --exec: the pipe becomes the program", () => {
  test("the program is the process the pipe was, and its exit is the one it chose", async () => {
    const run = await throughPipe(["--", "/bin/sh", "-c", `echo "$$"; exit ${EXIT_CHOSEN}`]);

    expect(run.out).toBe(`${run.pid}\n`);
    expect(run.code).toBe(EXIT_CHOSEN);
    expect(run.err).toBe("");
  });

  test("a signal that ends the program is the end of the process", async () => {
    const run = await throughPipe(["--", "/bin/sh", "-c", "kill -TERM $$; sleep 5"]);

    expect(run.signal).toBe("SIGTERM");
  });

  test("the program gets the environment the pipe was given, and what was carried past the pipe", async () => {
    const env = Object.fromEntries([
      ["PATH", SEARCH_PATH],
      ["SEATD_EXEC_MARK", "a b=c"],
    ]);
    const run = await throughPipe(["--set", "BUN_OPTIONS=--smol", "--", "/usr/bin/env"], env);

    expect(run.out.trimEnd().split("\n").toSorted()).toEqual([
      "BUN_OPTIONS=--smol",
      `PATH=${SEARCH_PATH}`,
      "SEATD_EXEC_MARK=a b=c",
    ]);
  });
});

describe("seatd-pipe --exec: what the program starts with", () => {
  test("the program starts with no signal ignored, as SIGPIPE, which Bun ignores", async () => {
    const run = await throughPipe(["--", "/bin/sh", "-c", "yes | head -n 1"]);

    expect(run.out).toBe("y\n");
    // With SIGPIPE ignored, `yes` would see its write fail and say so instead of ending.
    expect(run.err).toBe("");
  });

  test("the program has the descriptors a program started by itself has, none of the pipe's", async () => {
    const listing = ["/bin/ls", "/dev/fd"];
    const [piped, direct] = await Promise.all([throughPipe(["--", ...listing]), ran(listing)]);

    expect(piped.out).toBe(direct.out);
  });
});

describe("seatd-pipe --exec: what the program inherits", () => {
  test("the program has the open-file limit a program Bun starts has", async () => {
    const limits = ["/bin/sh", "-c", "ulimit -Sn; ulimit -Hn"];
    const [piped, direct] = await Promise.all([throughPipe(["--", ...limits]), ran(limits)]);

    expect(piped.out).toBe(direct.out);
  });

  test("a bare name is found on the PATH the program gets", async () => {
    const run = await throughPipe(["--", "sh", "-c", "echo found"]);

    expect(run.out).toBe("found\n");
  });

  test("a script with no #! line is run by the shell, as a shell would run it", async () => {
    const script = fileOf("plain", 'echo "plain $1"\n', RUNNABLE);
    const run = await throughPipe(["--", script, "word"]);

    expect(run.out).toBe("plain word\n");
    expect(run.code).toBe(0);
  });
});

describe("seatd-pipe --exec: a program that cannot start", () => {
  test("a name on no PATH folder ends with 127 and says so", async () => {
    const run = await throughPipe(["--", "seatd-exec-no-such-program"]);

    expect(run.code).toBe(NOT_FOUND_EXIT);
    expect(run.err).toBe("seatd-pipe: seatd-exec-no-such-program was not found on PATH\n");
  });

  test("a path to nothing ends with 127 and the system's reason", async () => {
    const run = await throughPipe(["--", "/nonexistent/seatd-exec-program"]);

    expect(run.code).toBe(NOT_FOUND_EXIT);
    expect(run.err).toBe("seatd-pipe: /nonexistent/seatd-exec-program did not start: ENOENT\n");
  });

  test("a file that may not run ends with 126 and the system's reason", async () => {
    const script = fileOf("unrunnable", "echo never\n", READABLE);
    const run = await throughPipe(["--", script]);

    expect(run.code).toBe(CANNOT_RUN_EXIT);
    expect(run.err).toBe(`seatd-pipe: ${script} did not start: EACCES\n`);
    expect(run.out).toBe("");
  });

  test("what is not a request is answered with the usage, and nothing starts", async () => {
    const answers = await Promise.all([
      throughPipe([]),
      throughPipe(["--"]),
      throughPipe(["/bin/echo", "started"]),
      // Only what the pipe must start without is carried: nothing else can be set through it.
      throughPipe(["--set", "PATH=/tmp", "--", "/bin/echo", "started"]),
      throughPipe(["--set", "BUN_OPTIONS", "--", "/bin/echo", "started"]),
    ]);

    for (const answer of answers) {
      expect(answer.code).toBe(USAGE_EXIT);
      expect(answer.out).toBe("");
      expect(answer.err).toBe("usage: seatd-pipe --exec [--set NAME=VALUE]... -- COMMAND [ARGUMENT ...]\n");
    }
  });
});
