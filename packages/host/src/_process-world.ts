import type { ProcessFacts } from "./process-facts.port.ts";
import type { ProcessWorld, WorldChild, WorldChildKind, WorldFile } from "./process-world.types.ts";

/*
 * The real world for the ProcessFacts suite: real children started with Bun.spawn. It holds nothing platform-bound,
 * so the same world runs the suite against Linux's adapter and against macOS's.
 */

const TERMINAL_CHILD = Bun.fileURLToPath(new URL("./_process-world-child.ts", import.meta.url));
/** Above Linux's largest pid (2^22) and macOS's (99,999), so no process has it. */
const NO_SUCH_PID = 4_206_649;
const COLUMNS = 80;
const ROWS = 24;
/** What a child of each kind runs: programs every platform has, so the world holds nothing platform-bound. */
const PROGRAMS = {
  sleeping: ["sh", "-c", "echo held; read -r line"],
  busy: ["sh", "-c", "echo held; while :; do :; done"],
} as const;
/** Bun holding 64 MiB it has written to, so every page of it is the process's own, and waiting. */
const MEMORY_HOLDER: readonly string[] = [
  process.execPath,
  "--eval",
  "globalThis.held = new Uint8Array(64 * 1048576).fill(1); console.log('held'); setInterval(() => undefined, 1_000_000);",
];
/** Opens its first argument to append and its second to read, as descriptors 3 and 4, says so, and waits holding them. */
const HOLD_FILES = 'exec 3>>"$1" 4<"$2"; echo held; read -r line';
const VARIABLE = "SEATD_WORLD_VARIABLE";
/**
 * What the child with a variable runs: Bun itself, waiting. Not `sleep`, since macOS shows no other process the
 * environment of a restricted binary, and its own sleep, sh and zsh are (measured on macOS 15.6, milestone 09).
 */
const VARIABLE_HOLDER: readonly string[] = [
  process.execPath,
  "--eval",
  "console.log('held'); setInterval(() => undefined, 1_000_000);",
];

function childOf(
  subprocess: Bun.Subprocess,
  more: Partial<Pick<WorldChild, "terminal" | "files" | "variable">> & { readonly folder?: string } = {},
): WorldChild {
  return {
    pid: subprocess.pid,
    parent: process.pid,
    terminal: more.terminal,
    files: more.files,
    variable: more.variable,
    signal: (name: "SIGSTOP" | "SIGCONT"): void => {
      subprocess.kill(name);
    },
    end: async (): Promise<void> => {
      subprocess.kill("SIGKILL");
      await subprocess.exited;
      if (more.folder !== undefined) {
        await Bun.spawn(["rm", "-rf", "--", more.folder]).exited;
      }
    },
  };
}

/** The device and inode the host's own stat gives a file. */
async function fileAt(path: string): Promise<WorldFile> {
  const stats = await Bun.file(path).stat();
  return { device: BigInt(stats.dev), inode: BigInt(stats.ino) };
}

/**
 * The child, once it has said it holds what it was started for: a spawn can return before the program it starts has
 * its environment (Linux) or its thread's id (macOS), let alone before that program has done anything.
 */
async function onceHeld<Child extends Bun.Subprocess<"ignore" | "pipe", "pipe", "ignore">>(
  subprocess: Child,
): Promise<Child> {
  const reader = subprocess.stdout.getReader();
  let said = "";
  while (!said.includes("held")) {
    const chunk = await reader.read();
    if (chunk.done) {
      throw new Error("the child ended before it held what it was started for");
    }
    said += new TextDecoder().decode(chunk.value);
  }
  reader.releaseLock();
  return subprocess;
}

/** A child holding one file open to write and another to read, in a folder of its own that ending it removes. */
async function childWithFiles(): Promise<WorldChild> {
  const folder = `/tmp/seatd-world-${crypto.randomUUID()}`;
  const writing = `${folder}/writing`;
  const reading = `${folder}/reading`;
  await Promise.all([Bun.write(writing, ""), Bun.write(reading, "")]);
  const subprocess = await onceHeld(
    Bun.spawn(["sh", "-c", HOLD_FILES, "world", writing, reading], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    }),
  );
  const files = { writing: await fileAt(writing), reading: await fileAt(reading) };
  return childOf(subprocess, { files, folder });
}

/** A child started with one variable of the world's. */
async function childWithVariable(): Promise<WorldChild> {
  const variable = { name: VARIABLE, value: crypto.randomUUID() };
  const subprocess = await onceHeld(
    Bun.spawn([...VARIABLE_HOLDER], {
      env: { ...Bun.env, [variable.name]: variable.value },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    }),
  );
  return childOf(subprocess, { variable });
}

/** A child holding its memory, answered once it says it holds it. */
async function holdingChild(): Promise<WorldChild> {
  return childOf(
    await onceHeld(Bun.spawn([...MEMORY_HOLDER], { stdin: "ignore", stdout: "pipe", stderr: "ignore" })),
  );
}

/** A child on a terminal of its own, with the device number its standard input reports. */
async function terminalChild(): Promise<WorldChild> {
  let written = "";
  const { promise: line, resolve } = Promise.withResolvers<string>();
  const subprocess = Bun.spawn([process.execPath, TERMINAL_CHILD], {
    terminal: {
      cols: COLUMNS,
      rows: ROWS,
      data: (_terminal: unknown, chunk: Uint8Array): void => {
        written += new TextDecoder().decode(chunk);
        const end = written.indexOf("\n");
        if (end >= 0) {
          resolve(written.slice(0, end).trim());
        }
      },
    },
  });
  return childOf(subprocess, { terminal: Number(await line) });
}

export function createRealProcessWorld(facts: ProcessFacts): ProcessWorld {
  return {
    facts,
    child: async (kind: WorldChildKind): Promise<WorldChild> => {
      if (kind === "on-terminal") {
        return await terminalChild();
      }
      if (kind === "with-open-files") {
        return await childWithFiles();
      }
      if (kind === "with-variable") {
        return await childWithVariable();
      }
      if (kind === "holding") {
        return await holdingChild();
      }
      const program = Bun.spawn([...PROGRAMS[kind]], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
      return childOf(await onceHeld(program));
    },
    pass: (ms: number): Promise<void> => Bun.sleep(ms),
    absentPid: (): number => NO_SUCH_PID,
  };
}
