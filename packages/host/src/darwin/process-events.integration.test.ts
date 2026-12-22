import { describe, expect, test } from "../_darwin-tests.ts";
import { processEventsContract } from "../process-events.contract.ts";
import type { ProcessEvent, ProcessEvents } from "../process-events.port.ts";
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
/** The looks below a process before the kernel is asked about it: as it is followed, and for what is new since. */
const LOOKS_BEFORE = 2;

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
