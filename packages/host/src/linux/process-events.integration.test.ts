import { readFileSync } from "node:fs";
import { describe, expect, test } from "../_linux-tests.ts";
import { processEventsContract, told } from "../process-events.contract.ts";
import type { ProcessEvent, ProcessEvents } from "../process-events.port.ts";
import { openLinuxProcessEvents } from "./process-events.adapter.ts";
import { createLinuxProcessFacts } from "./process-facts.adapter.ts";

/*
 * Linux's events against the running kernel. One before 6.6 gives them to root alone, and a container's is another
 * namespace: there the adapter must say it has none, and that is what is checked.
 */

const FIRST_RELEASE = "6.6.0";
const SHORT_RUNS = 50;
const EXIT_CODE = 7;
const SIGKILL = 9;
const SIGTERM = 15;
/** Enough processes, with nothing read meanwhile, to fill whatever buffer the machine allows. */
const FLOOD = 3000;

/** A program whose first thread ends at once, while a second one waits a moment and then runs `then`. */
function firstThreadLeaves(then: string): string {
  return [
    "import ctypes, os, threading, time",
    "def last():",
    "  time.sleep(0.3)",
    `  ${then}`,
    "threading.Thread(target=last).start()",
    "ctypes.CDLL(None).pthread_exit(None)",
  ].join("\n");
}

const openHere = (lost?: (reason: string) => void): ProcessEvents | undefined =>
  openLinuxProcessEvents(createLinuxProcessFacts(), lost);

function open(lost?: (reason: string) => void): ProcessEvents {
  const events = openHere(lost);
  if (events === undefined) {
    throw new Error("the kernel gives no events");
  }
  return events;
}

const probe = openHere();
probe?.close();

if (probe === undefined) {
  test("a kernel that gives this process no events is an older one, or another namespace's", () => {
    const release = readFileSync("/proc/sys/kernel/osrelease", "utf8").trim();
    const isOld = Bun.semver.order(release, FIRST_RELEASE) < 0;
    const isContained = readFileSync("/proc/1/comm", "utf8").trim() !== "systemd";
    expect(isOld || isContained).toBe(true);
  });
} else {
  describe("Linux ProcessEvents", () => {
    processEventsContract("Linux, over the process connector", open);

    test("no process is too short to be told of, and each end says how", async () => {
      const events = open();
      const heard: ProcessEvent[] = [];
      events.follow(process.pid, (event) => heard.push(event));
      const pids = Array.from(
        { length: SHORT_RUNS },
        () => Bun.spawnSync(["sh", "-c", `exit ${EXIT_CODE}`]).pid,
      );
      const killed = Bun.spawn(["sleep", "600"]);
      killed.kill("SIGKILL");
      await killed.exited;
      const ours = new Set([...pids, killed.pid]);
      const of = (wanted: ProcessEvent["kind"]): readonly ProcessEvent[] =>
        heard.filter(({ kind, pid }) => kind === wanted && ours.has(pid));
      await told(heard, () => of("exited").length > SHORT_RUNS);
      expect(of("started").map(({ pid }) => pid)).toEqual([...ours]);
      expect(of("exited")).toEqual([
        ...pids.map((pid): ProcessEvent => ({ kind: "exited", pid, code: EXIT_CODE, signal: null })),
        { kind: "exited", pid: killed.pid, code: null, signal: SIGKILL },
      ]);
      events.close();
    });

    test("a process outlives its first thread, and is told of until the last of its threads ends", async () => {
      const events = open();
      const heard: ProcessEvent[] = [];
      events.follow(process.pid, (event) => heard.push(event));
      const leaving = Bun.spawn(["python3", "-I", "-c", firstThreadLeaves(`os._exit(${EXIT_CODE})`)]);
      const becoming = Bun.spawn([
        "python3",
        "-I",
        "-c",
        firstThreadLeaves("os.execvp('sleep', ['sleep', '600'])"),
      ]);
      try {
        const isBecome = (event: ProcessEvent): boolean =>
          event.kind === "replaced" && event.pid === becoming.pid && event.command === "sleep";
        await told(heard, () => heard.some(isBecome));
        expect(heard.some(isBecome)).toBe(true);
        becoming.kill("SIGTERM");
        await Promise.all([leaving.exited, becoming.exited]);
        const endsOf = (wanted: number): readonly ProcessEvent[] =>
          heard.filter(({ kind, pid }) => kind === "exited" && pid === wanted);
        await told(heard, () => endsOf(leaving.pid).length > 0 && endsOf(becoming.pid).length > 0);
        expect(endsOf(leaving.pid)).toEqual([
          { kind: "exited", pid: leaving.pid, code: EXIT_CODE, signal: null },
        ]);
        expect(endsOf(becoming.pid)).toEqual([
          { kind: "exited", pid: becoming.pid, code: null, signal: SIGTERM },
        ]);
      } finally {
        leaving.kill("SIGKILL");
        becoming.kill("SIGKILL");
        events.close();
      }
    });

    // Alone, since while it floods the kernel every listener in this process loses events.
    test.serial(
      "after more than the kernel could keep, the loss is said and the tree is right again",
      async () => {
        const losses: string[] = [];
        const events = open((reason) => losses.push(reason));
        const heard: ProcessEvent[] = [];
        const before = Bun.spawn(["sleep", "600"]);
        events.follow(process.pid, (event) => heard.push(event));
        before.kill("SIGKILL");
        Bun.spawnSync(["sh", "-c", `i=0; while [ $i -lt ${FLOOD} ]; do (:); i=$((i+1)); done`]);
        const after = Bun.spawn(["sleep", "600"]);
        const isTold = (kind: string, pid: number): boolean =>
          heard.some((event) => event.kind === kind && event.pid === pid);
        await told(heard, () => isTold("exited", before.pid) && isTold("started", after.pid));
        expect(isTold("exited", before.pid)).toBe(true);
        expect(isTold("started", after.pid)).toBe(true);
        after.kill("SIGKILL");
        await after.exited;
        await told(heard, () => isTold("exited", after.pid));
        expect(isTold("exited", after.pid)).toBe(true);
        expect(losses.every((reason) => reason === "ENOBUFS")).toBe(true);
        events.close();
      },
    );
  });
}
