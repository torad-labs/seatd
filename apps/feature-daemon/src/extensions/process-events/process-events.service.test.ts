import { expect, test } from "bun:test";
import type { Following, ProcessEvent, ProcessEvents } from "@seatd/host/process-events.port";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { PROCESS_EVENTS_VERB, readProcessEventsReply } from "@seatd/protocol/process-events";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import type { ExtensionWaits } from "#server/verb-extension.port.ts";
import { createProcessEvents } from "./process-events.service.ts";

const ROOT = 10;
const THERE = 11;
const NEXT = 12;
const NOW = 99;
const FIRST_OF_MANY = 100;
const KEPT = 4096;
const UNREAD_MS = 120_000;

/** A host that says what the test makes happen, and who is followed. */
class ScriptedEvents implements ProcessEvents {
  readonly coverage = "complete";
  readonly followed = new Map<number, (event: ProcessEvent) => void>();
  there: readonly number[] = [];
  isWhole = true;
  isClosed = false;

  follow(root: number, hear: (event: ProcessEvent) => void): Following {
    this.followed.set(root, hear);
    for (const pid of this.there) {
      hear({ kind: "started", pid, parent: root, command: "sh", workDir: "/" });
    }
    const { isWhole } = this;
    const stop = (): void => {
      this.followed.delete(root);
    };
    return { isWhole, stop };
  }

  start(pid: number): void {
    this.followed.get(ROOT)?.({ kind: "started", pid, parent: ROOT, command: "sh", workDir: "/" });
  }

  close(): void {
    this.isClosed = true;
  }
}

function scene(host: ScriptedEvents | undefined): {
  readonly clock: ReturnType<typeof createManualClock>;
  read(args?: JsonObject, ended?: Promise<"deadline">): Promise<ReturnType<typeof readOk>>;
  close(): void;
} {
  const clock = createManualClock(1);
  let serial = 0;
  const extension = createProcessEvents({
    clock,
    ids: {
      uuid: (): string => {
        serial += 1;
        return `watch-${serial}`;
      },
    },
    open: () => host,
  });
  return {
    clock,
    async read(
      args: JsonObject = {},
      ended: Promise<"deadline"> = new Promise(() => undefined),
    ): Promise<ReturnType<typeof readOk>> {
      const call = extension.verbs.get(PROCESS_EVENTS_VERB)?.parse({ root: ROOT, ...args });
      if (call?.ok !== true || !("wait" in call.value)) {
        throw new Error("the request was not taken");
      }
      const waits: ExtensionWaits = {
        ended: () => ended,
        seat: () => Promise.reject(new Error("no seat view")),
        screen: () => Promise.reject(new Error("no screen view")),
      };
      const reply = await call.value.wait({ kind: "host" }, waits);
      if (!reply.ok) {
        throw new Error("the wait was refused");
      }
      return readOk(reply.value);
    },
    close: (): void => extension.shutdown?.(),
  };
}

function readOk(value: JsonObject): {
  watch: string;
  next: number;
  there: number;
  coverage: string;
  pids: number[];
} {
  const reply = readProcessEventsReply(value);
  if (!reply.ok) {
    throw new Error(reply.error.reason);
  }
  const { watch, next, there, coverage, events } = reply.value;
  return { watch, next, there, coverage, pids: events.map(({ pid }) => pid) };
}

test("a new watch says at once what is there, and going on waits for what happens next", async () => {
  const host = new ScriptedEvents();
  host.there = [THERE];
  const { read } = scene(host);
  const first = await read();
  expect(first).toEqual({ watch: "watch-1", next: 1, there: 1, coverage: "complete", pids: [THERE] });
  const later = read({ watch: first.watch, after: first.next });
  host.start(NEXT);
  expect(await later).toEqual({ watch: "watch-1", next: 2, there: 1, coverage: "complete", pids: [NEXT] });
  // Asked again from before, as after an answer that was lost on the way.
  expect((await read({ watch: first.watch, after: first.next })).pids).toEqual([NEXT]);
});

test("a wait that ends with no news keeps its place", async () => {
  const { read } = scene(new ScriptedEvents());
  const { watch, next } = await read();
  expect(await read({ watch, after: next }, Promise.resolve("deadline"))).toMatchObject({
    watch,
    next,
    pids: [],
  });
});

test("a caller of another daemon, or too far behind, begins again with what is there now", async () => {
  const host = new ScriptedEvents();
  const { read } = scene(host);
  const first = await read({ watch: "of-the-last-daemon", after: NEXT });
  expect(first.watch).toBe("watch-1");
  host.there = [NOW];
  for (let pid = FIRST_OF_MANY; pid <= FIRST_OF_MANY + KEPT; pid += 1) {
    host.start(pid);
  }
  const again = await read({ watch: first.watch, after: first.next });
  expect(again).toEqual({ watch: "watch-2", next: 1, there: 1, coverage: "complete", pids: [NOW] });
});

test("nobody is followed for a launcher that no longer asks, nor after the daemon closes", async () => {
  const host = new ScriptedEvents();
  const { read, clock, close } = scene(host);
  await read();
  expect([...host.followed.keys()]).toEqual([ROOT]);
  clock.advance(UNREAD_MS);
  expect(host.followed.size).toBe(0);
  await read();
  close();
  expect(host.followed.size).toBe(0);
  expect(host.isClosed).toBe(true);
});

test("a host that tells nothing is said to", async () => {
  expect(await scene(undefined).read()).toEqual({ watch: "", next: 0, there: 0, coverage: "none", pids: [] });
});

test("what runs there but could not be read is not said to be nothing", async () => {
  const host = new ScriptedEvents();
  host.isWhole = false;
  const { read } = scene(host);
  expect(await read({ watch: "of-the-last-daemon", after: NEXT })).toMatchObject({ coverage: "none" });
  expect(host.followed.size).toBe(0);
});

test("a request names a process, and a place only in a watch it names", () => {
  const verb = createProcessEvents({
    clock: createManualClock(1),
    ids: { uuid: (): string => "watch" },
    open: () => undefined,
  }).verbs.get(PROCESS_EVENTS_VERB);
  for (const args of [
    {},
    { root: 0 },
    { root: 1, after: 2 },
    { root: 1, watch: "w" },
    { root: 1, more: 1 },
  ]) {
    expect(verb?.parse(args).ok).toBe(false);
  }
});
