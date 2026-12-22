import { realpathSync } from "node:fs";
import { describe, expect, test } from "../_darwin-tests.ts";
import { createRealProcessWorld } from "../_process-world.ts";
import { processFactsContract } from "../process-facts.contract.ts";
import type { ProcessFact, ProcessIdentity, Read } from "../process-facts.port.ts";
import { createDarwinProcessFacts } from "./process-facts.adapter.ts";

describe("macOS ProcessFacts", () => {
  processFactsContract("macOS, over libproc and sysctl", () =>
    createRealProcessWorld(createDarwinProcessFacts()),
  );
});

/*
 * What only macOS's reads can get wrong: the Mach clock's CPU units, a zombie, a process of another user, whose fact
 * libproc refuses and whose identity sysctl's kinfo_proc gives with the start libproc gives its own, the kernel's
 * refusal to show another user's environment, the kernel's own strings after the environment, a table past the
 * limit, and a command name past Linux's 15 bytes.
 */

/** Long enough for a child to be in the state it was started for. */
const SETTLE_MS = 150;
/** When the zombie's process ends, after its shell has become sleep, and how long the test waits for it to. */
const ZOMBIE_AFTER_S = 0.2;
const ZOMBIE_SETTLE_MS = 500;
/** How long the CPU child burns, and how far the adapter's CPU time may be from the child's own count. */
const BURN_MS = 600;
const CPU_TOLERANCE = 0.2;
const MICROS_PER_TICK = 10_000;
/** A table past the limit: this many descriptors of one file, from 10 up. */
const HELD_FILES = 200;
const FIRST_HELD = 10;
const ROOMY = 512;
/** Longer than Linux's 15-byte command, within macOS's 32. */
const LONG_COMMAND = "seatd-a-command-past-15-bytes";
const VARIABLE = "SEATD_DARWIN_VARIABLE";
/** The kernel's own strings after a process's environment in its argument area (xnu, exec_add_apple_strings). */
const APPLE_STRINGS = ["ptr_munge", "executable_file", "main_stack"];

/** Bun burning CPU for a while, then writing its own CPU use and waiting to be ended. */
const BURN_THEN_REPORT = `const end = performance.now() + ${BURN_MS}; while (performance.now() < end) {} console.log(JSON.stringify(process.cpuUsage())); setInterval(() => undefined, 1e6);`;
/** Bun, waiting to be ended: a program whose environment macOS shows, unlike its platform binaries. */
const BUN_WAITING = "setInterval(() => undefined, 1e6);";

let made: ReturnType<typeof createDarwinProcessFacts> | undefined;

/** One adapter for these cases, made at the first test that reads, never when the file loads. */
function darwinFacts(): ReturnType<typeof createDarwinProcessFacts> {
  made ??= createDarwinProcessFacts();
  return made;
}

function known<Value>(read: Read<Value>): Value {
  if (read.kind !== "known") {
    throw new Error(`expected a known read, read ${JSON.stringify(read)}`);
  }
  return read.value;
}

/** Starts `argv` with nothing on its terminal streams, runs `body` with it, and ends and reaps it however the body ends. */
async function withChild(
  start: { readonly argv: readonly string[]; readonly env?: Record<string, string> },
  body: (child: Bun.Subprocess<"ignore", "pipe", "ignore">) => Promise<void>,
): Promise<void> {
  const child = Bun.spawn([...start.argv], {
    env: start.env ?? Bun.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  try {
    await body(child);
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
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

/** A folder of its own for one test, removed once `body` ends. */
async function inFolder(body: (folder: string) => Promise<void>): Promise<void> {
  const folder = `/tmp/seatd-darwin-facts-${crypto.randomUUID()}`;
  await Bun.write(`${folder}/.keep`, "");
  try {
    await body(folder);
  } finally {
    await Bun.spawn(["rm", "-rf", "--", folder]).exited;
  }
}

test("agrees on kernel process identity even when the runtime clock implies a different start", async () => {
  const adapter = new URL("process-facts.adapter.ts", import.meta.url).href;
  // Keep the fake runtime clock in the child; both kernel reads are real.
  const source = `
    import { createDarwinProcessFacts } from ${JSON.stringify(adapter)};
    const uptime = process.uptime;
    process.uptime = () => uptime() + 60;
    const facts = createDarwinProcessFacts();
    console.log(JSON.stringify([facts.fact(process.pid), facts.identity(process.pid)]));
  `;
  await withChild({ argv: [process.execPath, "--eval", source] }, async (child) => {
    const [task, identity]: [Read<ProcessFact>, Read<ProcessIdentity>] = JSON.parse(await firstLine(child));
    expect(known(task).start).toBe(known(identity).start);
  });
});

describe("macOS's reads of a process's life", () => {
  test("CPU time, in a fact's 10 ms and in use's microseconds, is the child's own count, through the Mach clock's units", () =>
    withChild({ argv: [process.execPath, "--eval", BURN_THEN_REPORT] }, async (child) => {
      const own: { readonly user: number; readonly system: number } = JSON.parse(await firstLine(child));
      const ownTicks = (own.user + own.system) / MICROS_PER_TICK;
      const read = known(darwinFacts().fact(child.pid)).cpuTicks;
      expect(Math.abs(read - ownTicks)).toBeLessThanOrEqual(ownTicks * CPU_TOLERANCE);
      const use = known(darwinFacts().use(child.pid));
      const ownUsec = own.user + own.system;
      expect(Math.abs(use.cpuUserUsec + use.cpuSystemUsec - ownUsec)).toBeLessThanOrEqual(
        ownUsec * CPU_TOLERANCE,
      );
    }));

  test("a child that exited and was never reaped is absent, as a zombie is", () =>
    // The child outlives the exec: a shell reaps a child that ends before it, and sleep, which replaces it, never does.
    withChild({ argv: ["sh", "-c", `sleep ${ZOMBIE_AFTER_S} & echo $!; exec sleep 600`] }, async (parent) => {
      const zombie = Number(await firstLine(parent));
      await Bun.sleep(ZOMBIE_SETTLE_MS);
      // It is still in the process table: its parent, now sleep, never reaps it.
      expect(() => process.kill(zombie, 0)).not.toThrow();
      expect(darwinFacts().fact(zombie).kind).toBe("absent");
      expect(darwinFacts().threads(zombie).kind).toBe("absent");
      expect(darwinFacts().identity(zombie).kind).toBe("absent");
    }));

  test("a child with no terminal has terminal 0 and no foreground group", () =>
    withChild({ argv: ["sleep", "600"] }, async (child) => {
      await Bun.sleep(SETTLE_MS);
      expect(known(darwinFacts().fact(child.pid))).toMatchObject({
        terminal: 0,
        foregroundGroup: 0,
        command: "sleep",
      });
    }));

  test("pid 1, another user's process, is unreadable or known and never absent", () => {
    const read: Read<ProcessFact> = darwinFacts().fact(1);
    expect(["unreadable", "known"]).toContain(read.kind);
    expect(["unreadable", "known"]).toContain(darwinFacts().threads(1).kind);
  });

  test("pid 1's fact is refused, as libproc refuses another user's, and its identity is known", () => {
    expect(darwinFacts().fact(1).kind).toBe("unreadable");
    expect(darwinFacts().identity(1)).toMatchObject({
      kind: "known",
      value: { pid: 1, parent: 0, terminal: 0 },
    });
  });

  test("a process's identity, from kinfo_proc, carries the start its task read gives, to the microsecond", () =>
    withChild({ argv: ["sleep", "600"] }, async (child) => {
      await Bun.sleep(SETTLE_MS);
      for (const pid of [process.pid, child.pid]) {
        expect(known(darwinFacts().identity(pid)).start).toBe(known(darwinFacts().fact(pid)).start);
      }
    }));
});

describe("macOS's read of a translated process", () => {
  test("says of this process what sysctl says of a child, which is translated as its parent is", () =>
    withChild({ argv: ["/usr/sbin/sysctl", "-n", "sysctl.proc_translated"] }, async (child) => {
      expect(darwinFacts().isTranslated?.(process.pid)).toBe((await firstLine(child)) === "1");
    }));
});

describe("macOS's reads of an environment", () => {
  test("the kernel's refusal to read another user's environment is unreadable, not absent", () => {
    // A platform binary owned by this user may expose its environment under the host's SIP policy.
    // launchd belongs to root, so XNU refuses the read independently of that policy.
    expect(darwinFacts().environment(1, [VARIABLE]).kind).toBe("unreadable");
  });

  test("an empty environment is unreadable, never a variable read as absent", () =>
    withChild({ argv: [process.execPath, "--eval", BUN_WAITING], env: {} }, async (child) => {
      await Bun.sleep(SETTLE_MS);
      expect(darwinFacts().environment(child.pid, [VARIABLE]).kind).toBe("unreadable");
    }));

  test("the kernel's own strings after the environment are not read as variables", () =>
    withChild(
      { argv: [process.execPath, "--eval", BUN_WAITING], env: { ...Bun.env, [VARIABLE]: "set" } },
      async (child) => {
        await Bun.sleep(SETTLE_MS);
        const variables = known(darwinFacts().environment(child.pid, [VARIABLE, ...APPLE_STRINGS]));
        expect([...variables]).toEqual([
          [VARIABLE, "set"],
          ...APPLE_STRINGS.map((name): [string, undefined] => [name, undefined]),
        ]);
      },
    ));
});

describe("macOS's reads of open files and commands", () => {
  test("a table past the limit is unreadable, and within a roomy one every held file is listed", () =>
    inFolder(async (folder) => {
      const file = `${folder}/held`;
      await Bun.write(file, "");
      const opens = Array.from({ length: HELD_FILES }, (_, index) => `${index + FIRST_HELD}<"$1"`).join(" ");
      await withChild(
        { argv: ["sh", "-c", `exec ${opens}; exec sleep 600`, "held", file] },
        async (child) => {
          await Bun.sleep(SETTLE_MS);
          expect(darwinFacts().openFiles(child.pid, HELD_FILES - 1).kind).toBe("unreadable");
          const { ino } = await Bun.file(file).stat();
          const { files, descriptors } = known(darwinFacts().openFiles(child.pid, ROOMY));
          expect(files.filter((open) => open.inode === BigInt(ino)).length).toBe(HELD_FILES);
          expect(descriptors).toBeGreaterThanOrEqual(HELD_FILES);
          expect(darwinFacts().openPaths(child.pid, HELD_FILES - 1).kind).toBe("unreadable");
          const paths = known(darwinFacts().openPaths(child.pid, ROOMY));
          const held = realpathSync(file);
          expect(paths.filter((path) => path === held).length).toBe(HELD_FILES);
        },
      );
    }));

  test("a command longer than 15 bytes is read whole", () =>
    inFolder(async (folder) => {
      const program = `${folder}/${LONG_COMMAND}`;
      // Bun's own binary, cloned (APFS): macOS's launch constraints stop an Apple binary copied out of /bin.
      await Bun.spawn(["cp", "-c", process.execPath, program]).exited;
      await withChild({ argv: [program, "--eval", BUN_WAITING] }, async (child) => {
        await Bun.sleep(SETTLE_MS);
        expect(known(darwinFacts().fact(child.pid)).command).toBe(LONG_COMMAND);
      });
    }));
});

/** The variables Claude Code sets for ps: the C locale, and UTC. */
const LOCALE = "LC_ALL";
const ZONE = "TZ";

/** What Claude Code runs on macOS to record a process's start (2.1.175 and 2.1.328 alike), trimmed as it trims it. */
async function claudeCodeStartOf(pid: number): Promise<string> {
  const ps = Bun.spawn(["ps", "-o", "lstart=", "-p", String(pid)], {
    env: { ...Bun.env, [LOCALE]: "C", [ZONE]: "UTC" },
    stdout: "pipe",
    stderr: "ignore",
  });
  const printed = await new Response(ps.stdout).text();
  await ps.exited;
  return printed.trim();
}

describe("macOS's starts as programs record them", () => {
  test("a start's UTC ctime form is what Claude Code's own command prints for the process", () =>
    withChild({ argv: ["sleep", "600"] }, async (child) => {
      await Bun.sleep(SETTLE_MS);
      const { start } = known(darwinFacts().fact(child.pid));
      expect(darwinFacts().startAs(start, "utc-ctime-seconds")).toBe(await claudeCodeStartOf(child.pid));
      expect(darwinFacts().startAs(start, "start")).toBe(start);
    }));
});
