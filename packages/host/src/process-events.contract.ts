import { describe, expect, test } from "bun:test";
import { longPath } from "./_long-path.ts";
import type { ProcessEvent, ProcessEvents } from "./process-events.port.ts";

/*
 * What ProcessEvents promises on every platform, against real processes. A helper too short to be looked for is
 * promised only where coverage is complete.
 */

/** Long enough for the slowest platform to have told of what a test did. */
const TELL_MS = 5000;
const LOOK_MS = 10;

type Started = Extract<ProcessEvent, { kind: "started" }>;

/** Everything told of what descends from `root` until `isEnough`, or until it is clear that it will not come. */
async function told(
  heard: readonly ProcessEvent[],
  isEnough: (events: readonly ProcessEvent[]) => boolean,
): Promise<readonly ProcessEvent[]> {
  const deadline = performance.now() + TELL_MS;
  while (!isEnough(heard) && performance.now() < deadline) {
    await Bun.sleep(LOOK_MS);
  }
  return heard;
}

function startOf(events: readonly ProcessEvent[], pid: number): Started | undefined {
  return events.find((event): event is Started => event.kind === "started" && event.pid === pid);
}

function hasExited(events: readonly ProcessEvent[], pid: number): boolean {
  return events.some((event) => event.kind === "exited" && event.pid === pid);
}

function commandsOf(events: readonly ProcessEvent[], pid: number): readonly (string | null)[] {
  return events.flatMap((event) => {
    if (event.pid === pid && event.kind !== "exited") {
      return [event.command];
    }
    return [];
  });
}

function childTests(open: () => ProcessEvents): void {
  test("a child of the process followed is told of when it starts and when it ends", async () => {
    const events = open();
    const heard: ProcessEvent[] = [];
    events.follow(process.pid, (event) => heard.push(event));
    const child = Bun.spawn(["sleep", "600"], { cwd: "/" });
    await told(heard, (all) => commandsOf(all, child.pid).includes("sleep"));
    expect(commandsOf(heard, child.pid)).toContain("sleep");
    expect(startOf(heard, child.pid)?.parent).toBe(process.pid);
    child.kill("SIGKILL");
    await child.exited;
    await told(heard, (all) => hasExited(all, child.pid));
    expect(hasExited(heard, child.pid)).toBe(true);
    events.close();
  });

  test("a process that was already there is told of, and what it starts outlives it", async () => {
    // Not `sh`, which on macOS starts as a launcher and then becomes the shell it chooses. The `:` keeps bash from
    // becoming its last command, so `cat` is a child, and it lasts until its input closes. It reads no startup file.
    const child = Bun.spawn(["bash", "--norc", "-p", "-c", "read line; cat; :"], { cwd: "/", stdin: "pipe" });
    const events = open();
    try {
      const heard: ProcessEvent[] = [];
      events.follow(process.pid, (event) => heard.push(event));
      expect(startOf(heard, child.pid)).toMatchObject({ parent: process.pid, command: "bash", workDir: "/" });
      child.stdin.write("go\n");
      child.stdin.flush();
      const isBelow = (event: ProcessEvent): boolean =>
        event.kind === "started" && event.parent === child.pid;
      await told(heard, (all) => all.some(isBelow));
      child.kill("SIGKILL");
      await child.exited;
      child.stdin.end();
      const below = heard.find(isBelow)?.pid ?? 0;
      await told(heard, (all) => hasExited(all, below));
      const ended = heard.filter(({ kind }) => kind === "exited").map(({ pid }) => pid);
      expect(ended.filter((pid) => pid === child.pid || pid === below)).toEqual([child.pid, below]);
    } finally {
      child.kill("SIGKILL");
      child.stdin.end();
      events.close();
    }
  });
}

function folderTests(open: () => ProcessEvents): void {
  test("a process is told of with its folder however long the path, and with none once it is too long to read", async () => {
    const long = longPath();
    const child = Bun.spawn(["bash", "--norc", "-p", "-c", "read line; exec sleep 600"], {
      cwd: long.folder,
      stdin: "pipe",
    });
    const events = open();
    try {
      const heard: ProcessEvent[] = [];
      events.follow(process.pid, (event) => heard.push(event));
      // macOS's /tmp is a link, and the kernel says where it leads.
      expect(startOf(heard, child.pid)?.workDir).toEndWith(long.folder);
      long.lengthen();
      child.stdin.write("go\n");
      child.stdin.flush();
      await told(heard, (all) => commandsOf(all, child.pid).includes("sleep"));
      expect(heard).toContainEqual({ kind: "replaced", pid: child.pid, command: "sleep", workDir: null });
      child.kill("SIGKILL");
      await child.exited;
      await told(heard, (all) => hasExited(all, child.pid));
      expect(hasExited(heard, child.pid)).toBe(true);
    } finally {
      child.kill("SIGKILL");
      events.close();
      long.remove();
    }
  });
}

function boundaryTests(open: () => ProcessEvents): void {
  test("nothing is told of a process outside the tree followed, nor after it is no longer followed", async () => {
    const events = open();
    const quiet = Bun.spawn(["sleep", "600"]);
    const below: ProcessEvent[] = [];
    const all: ProcessEvent[] = [];
    events.follow(quiet.pid, (event) => below.push(event));
    const { isWhole, stop } = events.follow(process.pid, (event) => all.push(event));
    const other = Bun.spawn(["sleep", "600"]);
    await told(all, (heard) => startOf(heard, other.pid) !== undefined);
    expect(isWhole).toBe(true);
    stop();
    const count = all.length;
    other.kill("SIGKILL");
    quiet.kill("SIGKILL");
    await Promise.all([other.exited, quiet.exited]);
    await told(below, (heard) => hasExited(heard, quiet.pid));
    expect(new Set(below.map(({ pid }) => pid))).toEqual(new Set([quiet.pid]));
    expect(all).toHaveLength(count);
    events.close();
  });
}

/** `open` starts a listener of its own for each test. */
function processEventsContract(name: string, open: () => ProcessEvents): void {
  describe(`ProcessEvents contract: ${name}`, () => {
    childTests(open);
    folderTests(open);
    boundaryTests(open);
  });
}

export { processEventsContract, told };
