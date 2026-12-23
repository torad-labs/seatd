import { describe, expect, test } from "../_darwin-tests.ts";
import { processEventsContract } from "../process-events.contract.ts";
import type { ProcessEvent, ProcessEvents } from "../process-events.port.ts";
import type { ProcessFacts } from "../process-facts.port.ts";
import { openDarwinProcessEvents } from "./process-events.adapter.ts";
import { createDarwinProcessFacts } from "./process-facts.adapter.ts";

function open(): ProcessEvents {
  const events = openDarwinProcessEvents(createDarwinProcessFacts());
  if (events === undefined) {
    throw new Error("the kernel gave no queue");
  }
  return events;
}

describe("macOS ProcessEvents", () => {
  processEventsContract("macOS, over kqueue", open);
});

const TELL_MS = 5000;
const LOOK_MS = 10;
/** The looks below the shell before the one for what it started until the kernel was asked about it. */
const LOOKS_BEFORE = 3;

test("a process found only while the kernel is asked about its parent is watched to its end", async () => {
  const shell = Bun.spawn(["sh", "-c", "sleep 600 & echo $!; wait"], { stdout: "pipe" });
  const { value } = await shell.stdout.getReader().read();
  const helper = Number(new TextDecoder().decode(value));
  const facts = createDarwinProcessFacts();
  let looks = 0;
  const events = openDarwinProcessEvents({
    ...facts,
    children: (pid: number) => {
      const below = facts.children(pid);
      if (pid !== shell.pid || below.kind !== "known") {
        return below;
      }
      looks += 1;
      return { ...below, value: below.value.filter((child) => child !== helper || looks > LOOKS_BEFORE) };
    },
  });
  const heard: ProcessEvent[] = [];
  events?.follow(process.pid, (event) => heard.push(event));
  const isTold = (kind: ProcessEvent["kind"]): boolean =>
    heard.some((event) => event.kind === kind && event.pid === helper);
  expect(isTold("started")).toBe(true);
  process.kill(helper, "SIGKILL");
  const deadline = performance.now() + TELL_MS;
  while (!isTold("exited") && performance.now() < deadline) {
    await Bun.sleep(LOOK_MS);
  }
  expect(isTold("exited")).toBe(true);
  shell.kill("SIGKILL");
  events?.close();
});

/** Waits, without letting anything else run, until `pid` is the program `command`. */
function becomes(facts: ProcessFacts, pid: number, command: string): void {
  const deadline = performance.now() + TELL_MS;
  while (performance.now() < deadline) {
    const read = facts.fact(pid);
    if (read.kind === "known" && read.value.command === command) {
      return;
    }
    Bun.sleepSync(1);
  }
  throw new Error(`${pid} never became ${command}`);
}

test("a process that becomes another program just after it was read is told of as that one", async () => {
  const shell = Bun.spawn(["sh", "-c", "echo up; read -r line; exec sleep 600"], {
    stdin: "pipe",
    stdout: "pipe",
  });
  await shell.stdout.getReader().read();
  const facts = createDarwinProcessFacts();
  let isRead = false;
  const events = openDarwinProcessEvents({
    ...facts,
    fact: (pid: number) => {
      const read = facts.fact(pid);
      if (pid === shell.pid && !isRead) {
        isRead = true;
        shell.stdin.write("go\n");
        shell.stdin.flush();
        becomes(facts, pid, "sleep");
      }
      return read;
    },
  });
  const commands: (string | null)[] = [];
  try {
    events?.follow(process.pid, (event) => {
      if (event.pid === shell.pid && event.kind !== "exited") {
        commands.push(event.command);
      }
    });
    const deadline = performance.now() + TELL_MS;
    while (commands.at(-1) !== "sleep" && performance.now() < deadline) {
      await Bun.sleep(LOOK_MS);
    }
    expect(commands).toHaveLength(2);
    expect(commands.at(-1)).toBe("sleep");
  } finally {
    shell.kill("SIGKILL");
    events?.close();
  }
});
