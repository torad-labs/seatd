import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { expect, test } from "../_darwin-tests.ts";
import type { Result } from "../result.ts";
import { procPidFdInfo, procPidInfo } from "./libsystem.ts";
import { descriptorBuffers, type OpenFilesReads, openFilesOf } from "./open-files.ts";

/*
 * A child process whose descriptor table changes while libproc reads it: the reader retries the pass and still
 * answers the table's regular files, or says unreadable when the table never settles. macOS has no per-descriptor
 * file the read opens (no /proc fdinfo), so the read is parked at its libproc call instead: openFilesOf takes its
 * two libproc calls as a port, and the test wraps them to pause after one real listing on a named pipe until a helper
 * has changed the child's real table. Every answer is still libproc's own; only the moment in between is the test's.
 */

/** Descriptors the child holds: two files at start, and one added or toggled during the read. */
const LIMIT = 64;
/** Both listings of every pass pause and change the table: enough for MAX_PASSES passes (two listings each). */
const ENDLESS_PAUSES = 16;
const READY = "ready";

/**
 * The child: opens two files on fds 3 and 4, says it is ready, then obeys one command per line on the request pipe
 * and answers on the response pipe. `add` opens the added file on fd 5, `close` opens it on fd 5 and closes fd 4, and
 * `toggle` opens and closes fd 5 in turn.
 */
const TARGET: string = String.raw`exec 3<"$1" 4<"$2"
printf 'ready\n'
open=0
while IFS= read -r cmd < "$4"; do
  case "$cmd" in
    add) exec 5<"$3" ;;
    close) exec 5<"$3" && exec 4<&- ;;
    toggle)
      if [ "$open" = 0 ]; then
        exec 5<"$3"
        open=1
      else
        exec 5<&-
        open=0
      fi
      ;;
  esac
  printf 'done\n' > "$5"
done
sleep 600`;

/**
 * The helper: each time the reader pauses at the signal pipe, sends `command` to the child, waits for its answer,
 * then releases the reader through the proceed pipe.
 */
const CHANGER: string = String.raw`i=0
while [ "$i" -lt "$6" ]; do
  read -r _ < "$1"
  printf '%s\n' "$2" > "$3"
  read -r _ < "$4"
  printf 'go\n' > "$5"
  i=$((i + 1))
done`;

interface Scene {
  readonly folder: string;
  readonly held1: string;
  readonly held2: string;
  readonly added: string;
  readonly signal: string;
  readonly proceed: string;
  readonly target: Bun.Subprocess<"ignore", "pipe", "ignore">;
}

async function run(command: readonly string[]): Promise<void> {
  await Bun.spawn([...command], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
}

/** The first line a child writes. */
async function firstLine(child: Bun.Subprocess<"ignore", "pipe", "ignore">): Promise<string> {
  let written = "";
  for await (const chunk of child.stdout) {
    written += new TextDecoder().decode(chunk);
    if (written.includes("\n")) {
      break;
    }
  }
  return written.slice(0, written.indexOf("\n"));
}

/** Ends the processes `programs` and removes `folder`, however the test body ends. */
async function closeScene(programs: readonly Bun.Subprocess[], folder: string): Promise<void> {
  for (const program of programs) {
    program.kill();
  }
  await Promise.all(programs.map((program) => program.exited));
  await run(["rm", "-rf", "--", folder]);
}

/** The four named pipes one scene's helper, target and reader synchronize through. */
async function pipesIn(folder: string): Promise<{
  readonly signal: string;
  readonly proceed: string;
  readonly request: string;
  readonly response: string;
}> {
  const pipes = {
    signal: `${folder}/signal`,
    proceed: `${folder}/proceed`,
    request: `${folder}/request`,
    response: `${folder}/response`,
  };
  for (const pipe of Object.values(pipes)) {
    await run(["mkfifo", "--", pipe]);
  }
  return pipes;
}

/** A child holding two files, ready for commands, and a helper that will change them on `command` at each pause. */
async function withScene(
  options: { readonly command: string; readonly pauses: number },
  body: (scene: Scene) => void,
): Promise<void> {
  const folder = `${Bun.env.HOME ?? "/tmp"}/seatd-darwin-open-files-${crypto.randomUUID()}`;
  mkdirSync(folder, { recursive: true });
  const held1 = `${folder}/held-one`;
  const held2 = `${folder}/held-two`;
  const added = `${folder}/added`;
  writeFileSync(held1, "one");
  writeFileSync(held2, "two");
  writeFileSync(added, "three");
  const { signal, proceed, request, response } = await pipesIn(folder);
  const target = Bun.spawn(["/bin/sh", "-c", TARGET, "target", held1, held2, added, request, response], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const programs: Bun.Subprocess[] = [target];
  try {
    if ((await firstLine(target)) !== READY) {
      throw new Error("the target did not become ready");
    }
    const changer = Bun.spawn(
      [
        "/bin/sh",
        "-c",
        CHANGER,
        "changer",
        signal,
        options.command,
        request,
        response,
        proceed,
        String(options.pauses),
      ],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
    );
    programs.push(changer);
    body({ folder, held1, held2, added, signal, proceed, target });
  } finally {
    await closeScene(programs, folder);
  }
}

/** The libproc reads, real except that the first `pauses` listings park on the signal and proceed pipes. */
function pausingReads(scene: Scene, pauses: number): OpenFilesReads {
  let paused = 0;
  return {
    pidInfo(
      request: { readonly pid: number; readonly flavor: number },
      into: Uint8Array,
    ): Result<number, number> {
      const answer = procPidInfo(request, into);
      if (paused < pauses) {
        paused += 1;
        writeFileSync(scene.signal, "paused\n");
        readFileSync(scene.proceed, "utf8");
      }
      return answer;
    },
    pidFdInfo(
      request: { readonly pid: number; readonly descriptor: number; readonly flavor: number },
      into: Uint8Array,
    ): Result<number, number> {
      return procPidFdInfo(request, into);
    },
  };
}

function pathsIn(read: ReturnType<typeof openFilesOf>, folder: string): readonly string[] {
  if (read.kind !== "known") {
    throw new Error(`expected known open files, read ${JSON.stringify(read)}`);
  }
  const root = realpathSync(folder);
  return read.value.files
    .flatMap((file) => file.path ?? [])
    .map((path) => realpathSync(path))
    .filter((path) => path.startsWith(root))
    .toSorted((left, right) => left.localeCompare(right));
}

test("a descriptor added while the table is read is listed in the stable answer", () =>
  withScene({ command: "add", pauses: 1 }, (scene) => {
    const read = openFilesOf(
      { pid: scene.target.pid, limit: LIMIT },
      descriptorBuffers(),
      pausingReads(scene, 1),
    );
    expect(pathsIn(read, scene.folder)).toEqual(
      [scene.added, scene.held1, scene.held2]
        .map((path) => realpathSync(path))
        .toSorted((left, right) => left.localeCompare(right)),
    );
  }));

test("a descriptor closed while the table is read is left out and the table is read again", () =>
  withScene({ command: "close", pauses: 1 }, (scene) => {
    const read = openFilesOf(
      { pid: scene.target.pid, limit: LIMIT },
      descriptorBuffers(),
      pausingReads(scene, 1),
    );
    expect(pathsIn(read, scene.folder)).toEqual(
      [scene.added, scene.held1]
        .map((path) => realpathSync(path))
        .toSorted((left, right) => left.localeCompare(right)),
    );
  }));

test("a table that never holds still is unreadable after the bound, never a shorter list", () =>
  withScene({ command: "toggle", pauses: ENDLESS_PAUSES }, (scene) => {
    const read = openFilesOf(
      { pid: scene.target.pid, limit: LIMIT },
      descriptorBuffers(),
      pausingReads(scene, ENDLESS_PAUSES),
    );
    expect(read.kind).toBe("unreadable");
    expect(JSON.stringify(read)).toContain("did not hold still for 8 passes");
  }));
