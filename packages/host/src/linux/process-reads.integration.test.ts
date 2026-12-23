import { describe, expect, test } from "bun:test";
import { testsOn } from "../_platform-tests.ts";
import type { ProcessFact, Read } from "../process-facts.port.ts";
import { writeOwnSelf } from "./_own-proc.ts";
import { openPathsOf } from "./open-files.ts";
import { createLinuxProcessFacts } from "./process-facts.adapter.ts";

/*
 * What only Linux's reader can get wrong in the reads milestone 03's algorithms use: a /proc replaced under it, each
 * thread's own children and descriptor table, the environment's bound, and the terminal-read proof over a real child.
 * The written cases hold no real process; the terminal case starts one, so it runs on Linux alone.
 */

const PID = 5150;
const OTHER_THREAD = 5151;
const NOBODY = 5199;
const FIRST_CHILD = 6001;
const SECOND_CHILD = 6002;
const THIRD_CHILD = 6003;
/** Past the contract's 65,536-byte bound on an environment. */
const LONG_ENVIRONMENT_BYTES = 70_000;
/** The descriptors the written tables hold: the log in both threads' tables, the notes in one. */
const LOG = 3;
const NOTES = 4;
/** Every entry of both tables, the shared log counted in each. */
const TABLE_ENTRIES = 3;
/** A limit above the tables' entries, and one below them. */
const ROOMY = 8;
const TOO_FEW = 2;
/** fdinfo's flags for a descriptor open to write (O_WRONLY | O_APPEND) and one open to read (O_RDONLY). */
const WRITE_FLAGS = "02001";
const READ_FLAGS = "0100000";
const SELF_STAT = "1 (self) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0\n";
/** Long enough for a child to block in its first read of its terminal. */
const SETTLE_MS = 300;
const COLUMNS = 80;
const ROWS = 24;

async function run(command: readonly string[]): Promise<void> {
  await Bun.spawn([...command], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
}

/** A private /proc and one reader, even when a thread's files change between reads. */
async function withProc(
  body: (root: string, facts: ReturnType<typeof createLinuxProcessFacts>) => Promise<void>,
): Promise<void> {
  const root = `/tmp/seatd-proc-reads-${crypto.randomUUID()}`;
  try {
    await writeOwnSelf(root, SELF_STAT);
    await body(root, createLinuxProcessFacts({ procRoot: root }));
  } finally {
    await run(["rm", "-rf", "--", root]);
  }
}

function replacedRootTests(): void {
  test("a /proc replaced since the reader was made reads a missing pid as unreadable, never absent", async () => {
    const root = `/tmp/seatd-proc-reads-${crypto.randomUUID()}`;
    try {
      await writeOwnSelf(root, SELF_STAT);
      const facts = createLinuxProcessFacts({ procRoot: root });
      expect(facts.fact(NOBODY).kind).toBe("absent");
      // Moved aside, not removed, so the new folder cannot be given the old one's inode.
      await run(["mv", "--", root, `${root}-before`]);
      await writeOwnSelf(root, SELF_STAT);
      expect(facts.fact(NOBODY).kind).toBe("unreadable");
      expect(facts.threads(NOBODY).kind).toBe("unreadable");
    } finally {
      await run(["rm", "-rf", "--", root, `${root}-before`]);
    }
  });
}

function foreignTableTests(): void {
  test("a /proc that names no process of this one's own, with no `self` or one that is no link, reads a missing pid as unreadable", async () => {
    const withoutSelf = `/tmp/seatd-proc-reads-${crypto.randomUUID()}`;
    const selfNoLink = `/tmp/seatd-proc-reads-${crypto.randomUUID()}`;
    try {
      await run(["mkdir", "-p", "--", withoutSelf]);
      await Bun.write(`${selfNoLink}/self`, String(process.pid));
      expect(createLinuxProcessFacts({ procRoot: withoutSelf }).fact(NOBODY).kind).toBe("unreadable");
      expect(createLinuxProcessFacts({ procRoot: selfNoLink }).fact(NOBODY).kind).toBe("unreadable");
    } finally {
      await run(["rm", "-rf", "--", withoutSelf, selfNoLink]);
    }
  });
}

/** A live thread's stat line. */
function threadStat(thread: number): string {
  return `${thread} (thread) S 1 ${PID} ${PID} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n`;
}

function childrenTests(): void {
  test("every thread contributes sorted children; losing a single thread's list invalidates the read", async () => {
    await withProc(async (root, facts) => {
      const task = `${root}/${PID}/task`;
      const other = `${task}/${OTHER_THREAD}/children`;
      await Bun.write(`${task}/${PID}/children`, `${THIRD_CHILD} ${FIRST_CHILD}\n`);
      await Bun.write(`${task}/${PID}/stat`, threadStat(PID));
      await Bun.write(`${task}/${OTHER_THREAD}/stat`, threadStat(OTHER_THREAD));
      await Bun.write(other, `${SECOND_CHILD}\n`);
      expect(facts.children(PID)).toEqual({ kind: "known", value: [FIRST_CHILD, SECOND_CHILD, THIRD_CHILD] });
      await Bun.file(other).delete();
      expect(facts.children(PID).kind).toBe("unreadable");
      expect(facts.children(NOBODY).kind).toBe("absent");
    });
  });
}

function openFilesTests(): void {
  test("open files are every thread's table together, each regular file once, writable as fdinfo says", async () => {
    await withProc(async (root, facts) => {
      await Bun.write(`${root}/files/log`, "");
      await Bun.write(`${root}/files/notes`, "");
      const tables = [
        { task: PID, descriptor: LOG, target: `${root}/files/log`, flags: WRITE_FLAGS },
        { task: OTHER_THREAD, descriptor: LOG, target: `${root}/files/log`, flags: WRITE_FLAGS },
        { task: OTHER_THREAD, descriptor: NOTES, target: `${root}/files/notes`, flags: READ_FLAGS },
      ];
      for (const entry of tables) {
        const table = `${root}/${PID}/task/${entry.task}`;
        await Bun.write(`${table}/fdinfo/${entry.descriptor}`, `pos:\t0\nflags:\t${entry.flags}\n`);
        await run(["mkdir", "-p", `${table}/fd`]);
        await run(["ln", "-s", entry.target, `${table}/fd/${entry.descriptor}`]);
      }
      expect(facts.openFiles(PID, TOO_FEW).kind).toBe("unreadable");
      const read = facts.openFiles(PID, ROOMY);
      if (read.kind !== "known") {
        throw new Error(`expected known open files, read ${read.kind}`);
      }
      expect(read.value.descriptors).toBe(TABLE_ENTRIES);
      expect(
        read.value.files.map((file) => [file.descriptor, file.isWritable, file.path.split("/").at(-1)]),
      ).toEqual([
        [LOG, true, "log"],
        [NOTES, false, "notes"],
      ]);
    });
  });
}

function unreadableDescriptorTests(): void {
  test("a descriptor whose access mode cannot be read leaves the open files unreadable, never a shorter list", async () => {
    const write = async (root: string): Promise<unknown> => {
      const table = `${root}/${PID}/task/${PID}`;
      await Bun.write(`${root}/files/log`, "");
      await run(["mkdir", "-p", `${table}/fd`, `${table}/fdinfo/${LOG}`]);
      await run(["ln", "-s", `${root}/files/log`, `${table}/fd/${LOG}`]);
      return undefined;
    };
    await withProc(async (root, facts) => {
      await write(root);
      expect(facts.openFiles(PID, ROOMY).kind).toBe("unreadable");
    });
  });
}

function openPathsTests(): void {
  test("open paths are read from the links alone: a file that is not there is still named, a socket is not", async () => {
    const write = async (root: string): Promise<unknown> => {
      await run(["mkdir", "-p", `${root}/${PID}/fd`]);
      // Nothing is at this path: a read that touched the file, as a stat does, could not name it.
      await run(["ln", "-s", "/nowhere/hung-mount/seatd.db", `${root}/${PID}/fd/${LOG}`]);
      await run(["ln", "-s", "socket:[4242]", `${root}/${PID}/fd/${NOTES}`]);
      return undefined;
    };
    await withProc(async (root) => {
      await write(root);
      expect(openPathsOf(root, { pid: PID, limit: ROOMY })).toEqual(["/nowhere/hung-mount/seatd.db"]);
      expect(openPathsOf(root, { pid: PID, limit: 1 })).toBeUndefined();
    });
  });
}

function environmentTests(): void {
  test("an environment past its bound is unreadable, and a name written twice answers its first value", async () => {
    await withProc(async (root, facts) => {
      const path = `${root}/${PID}/environ`;
      await Bun.write(path, `NAME=${"x".repeat(LONG_ENVIRONMENT_BYTES)}\0`);
      expect(facts.environment(PID, ["NAME"]).kind).toBe("unreadable");
      await Bun.write(path, ["NAME=first", "OTHER=x", "NAME=second", "=nameless", ""].join("\0"));
      const values = facts.environment(PID, ["NAME", "MISSING"]);
      expect(values).toEqual({
        kind: "known",
        value: new Map([
          ["NAME", "first"],
          ["MISSING", undefined],
        ]),
      });
    });
  });
}

describe("Linux's /proc reader, for the observation core", () => {
  replacedRootTests();
  foreignTableTests();
  childrenTests();
  openFilesTests();
  unreadableDescriptorTests();
  openPathsTests();
  environmentTests();
});

/** The fact a read knew, failing the test when it knew none. */
function known(read: Read<ProcessFact>): ProcessFact {
  if (read.kind !== "known") {
    throw new Error(`expected a known fact, read ${JSON.stringify(read)}`);
  }
  return read.value;
}

testsOn("linux", () => {
  describe("Linux's terminal-read proof", () => {
    test("a child blocked reading its terminal is proven reading it; a child off a terminal is not", async () => {
      const facts = createLinuxProcessFacts();
      // The shell builtin blocks in read(2); uutils head -c uses splice(2) on Linux.
      const reading = Bun.spawn(["/bin/sh", "-c", "read -r line"], {
        terminal: { cols: COLUMNS, rows: ROWS },
      });
      const sleeping = Bun.spawn(["sleep", "600"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      try {
        await Bun.sleep(SETTLE_MS);
        expect(facts.hasTerminalInputWait(known(facts.fact(reading.pid)))).toBe(true);
        expect(facts.hasTerminalInputWait(known(facts.fact(sleeping.pid)))).toBe(false);
      } finally {
        reading.kill("SIGKILL");
        sleeping.kill("SIGKILL");
        await Promise.all([reading.exited, sleeping.exited]);
      }
    });
  });
});
