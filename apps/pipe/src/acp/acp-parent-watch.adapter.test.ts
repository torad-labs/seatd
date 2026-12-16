import { expect, test } from "bun:test";
import type { ProcessIdentity, Read } from "@seatd/host/process-facts.port";
import { parseProcessStart } from "@seatd/host/process-start";
import type { JsonRecord } from "./acp.types.ts";
import { edgesBehind, launcherWatchOf, type ParentWatch, watchParent } from "./acp-parent-watch.adapter.ts";

/*
 * A translator notices its launcher's death and closes its session within a bound. The launcher is known by the life
 * of its pid it said it is, read from the host, and only where it said nothing by the pid the system gives for the
 * translator's parent. The reads are given here; the real ones are made by a real translator beside a real launcher
 * in `acp-launcher-death.adapter.integration.test.ts`, and by the packaged scenario that kills a launcher
 * (`acp-stop-product-connection.integration.test.ts`). What a death seen here ends and leaves, among real processes,
 * is `acp-parent-watch.adapter.integration.test.ts`.
 */

const POLL_MS = 1;
/** Long enough for many reads of the launcher, and for whatever one of them settled to be seen. */
const SETTLE_MS = 20;
const LAUNCHER = 4242;
const SUBREAPER = 977;
const WRAPPER = 5151;
const BOUND_MS = 4000;
const START = "880011";
const OTHER_START = "880012";

/** How many times a watch has called back, asked after many reads of the launcher. */
async function seenBy(watch: ParentWatch): Promise<{ count: number }> {
  const seen = { count: 0 };
  watch.onGone((): void => {
    seen.count += 1;
  });
  await Bun.sleep(SETTLE_MS);
  return seen;
}

function known(start: string): Read<ProcessIdentity> {
  const parsed = parseProcessStart(start);
  if (parsed === undefined) {
    throw new Error(`${start} is no process start`);
  }
  return { kind: "known", value: { pid: LAUNCHER, start: parsed, parent: 1, terminal: 0 } };
}

const ABSENT: Read<ProcessIdentity> = { kind: "absent" };
const UNREADABLE: Read<ProcessIdentity> = { kind: "unreadable", reason: "the host did not answer" };

test.each([
  { label: "the first process", adopter: 1 },
  // On a machine with a subreaper the new parent is the subreaper, whose pid is not 1.
  { label: "a subreaper", adopter: SUBREAPER },
])(
  "a launcher that said nothing of itself and dies, leaving the process to $label, is seen gone once",
  async ({ adopter }) => {
    let parent = LAUNCHER;
    const watch = watchParent({ pollMs: POLL_MS, ppid: (): number => parent });
    const seen = await seenBy(watch);
    expect(seen.count).toBe(0);
    parent = adopter;
    await Bun.sleep(SETTLE_MS);
    expect(seen.count).toBe(1);
    watch.stop();
  },
);

test("a launcher that lives is never seen gone, and a watch that is stopped reads no more", async () => {
  let reads = 0;
  const watch = watchParent({
    pollMs: POLL_MS,
    ppid: (): number => {
      reads += 1;
      return LAUNCHER;
    },
  });
  const seen = await seenBy(watch);
  expect(seen.count).toBe(0);
  watch.stop();
  const before = reads;
  await Bun.sleep(SETTLE_MS);
  expect(reads).toBe(before);
  expect(seen.count).toBe(0);
});

/*
 * The launcher's life as the host answers for the pid it said, against what the translator's parent pid does. The
 * host's answer alone decides, and only an answer that the launcher is no more ends the session: no such process, or
 * another life of its pid. A read the host did not answer is neither. The parent's pid is never asked of a launcher
 * that said which process it is, since behind a wrapper it is the wrapper's and never changes.
 */
test.each([
  {
    label: "that very life, though the parent changed",
    read: known(START),
    parent: SUBREAPER,
    isGone: false,
  },
  { label: "another life of its pid", read: known(OTHER_START), parent: WRAPPER, isGone: true },
  {
    label: "no such process, though a wrapper is still the parent",
    read: ABSENT,
    parent: WRAPPER,
    isGone: true,
  },
  // A read that was not answered says nothing of the launcher, whatever the parent's pid does meanwhile.
  {
    label: "no answer, though a wrapper is still the parent",
    read: UNREADABLE,
    parent: WRAPPER,
    isGone: false,
  },
  { label: "no answer, and another parent", read: UNREADABLE, parent: SUBREAPER, isGone: false },
])(
  "a launcher that said which process it is, read later as $label: gone is $isGone",
  async ({ read, parent, isGone }) => {
    let answer: Read<ProcessIdentity> = known(START);
    let ppid = WRAPPER;
    const watch = watchParent({
      pollMs: POLL_MS,
      ppid: (): number => ppid,
      launcher: { pid: LAUNCHER, start: START },
      identity: (): Read<ProcessIdentity> => answer,
    });
    const seen = await seenBy(watch);
    expect(seen.count).toBe(0);
    answer = read;
    ppid = parent;
    await Bun.sleep(SETTLE_MS);
    expect(seen.count).toBe(Number(isGone));
    watch.stop();
  },
);

test.each([
  { label: "is no process any more", read: ABSENT },
  { label: "is another life of its pid", read: known(OTHER_START) },
])(
  "a launcher that $label before the first read is seen gone in that read, with nothing waited for",
  ({ read }) => {
    let count = 0;
    const watch = watchParent({
      pollMs: POLL_MS,
      ppid: (): number => WRAPPER,
      launcher: { pid: LAUNCHER, start: START },
      identity: (): Read<ProcessIdentity> => read,
    });
    watch.onGone((): void => {
      count += 1;
    });
    expect(count).toBe(1);
    watch.stop();
  },
);

test("a launcher that said which process it is, on a host with no reads at all, is never seen gone: nothing says it died", async () => {
  const watch = watchParent({
    pollMs: POLL_MS,
    ppid: (): number => WRAPPER,
    launcher: { pid: LAUNCHER, start: START },
  });
  const seen = await seenBy(watch);
  expect(seen.count).toBe(0);
  watch.stop();
});

/*
 * What follows a read the host did not answer, as the next read that it does answer says. The unread read ends
 * nothing; the launcher is read again, and only what the host then says of it decides.
 */
test.each([
  { label: "that very life", answered: known(START), gone: 0 },
  { label: "another life of its pid", answered: known(OTHER_START), gone: 1 },
  { label: "no such process", answered: ABSENT, gone: 1 },
])(
  "a launcher the host does not answer for, at the first read and for many after, and then answers for as $label, is seen gone $gone time(s), and the unanswered reads are said once",
  async ({ answered, gone }) => {
    let answer: Read<ProcessIdentity> = UNREADABLE;
    const lines: string[] = [];
    const watch = watchParent({
      pollMs: POLL_MS,
      ppid: (): number => WRAPPER,
      launcher: { pid: LAUNCHER, start: START },
      identity: (): Read<ProcessIdentity> => answer,
      log: (line: string): void => {
        lines.push(line);
      },
    });
    const seen = await seenBy(watch);
    // Many reads went unanswered: the launcher is not gone for that, and it was said once.
    expect(seen.count).toBe(0);
    expect(lines).toEqual([
      "seatd-pipe: the launcher could not be read (the host did not answer); it is not taken for gone, and is read again",
    ]);
    answer = answered;
    await Bun.sleep(SETTLE_MS);
    expect(seen.count).toBe(gone);
    expect(lines).toHaveLength(1);
    watch.stop();
  },
);

test("a launcher that said nothing of itself is known by the parent's pid alone, whatever the host would answer", async () => {
  let reads = 0;
  const watch = watchParent({
    pollMs: POLL_MS,
    ppid: (): number => LAUNCHER,
    identity: (): Read<ProcessIdentity> => {
      reads += 1;
      return UNREADABLE;
    },
  });
  const seen = await seenBy(watch);
  // The same parent all along: it lives, and the host was never asked for a launcher nobody named.
  expect(seen.count).toBe(0);
  expect(reads).toBe(0);
  watch.stop();
});

/** A watch the test ends when it says. */
function heldWatch(): { readonly parent: ParentWatch; die(): void } {
  let seen: (() => void) | undefined;
  return {
    parent: {
      onGone: (heard: () => void): void => {
        seen = heard;
      },
      stop: (): void => undefined,
    },
    die: (): void => seen?.(),
  };
}

test("a translator whose launcher dies ends its agents first, then bounds its end and closes its session, in one turn", async () => {
  const held = heldWatch();
  const did: string[] = [];
  const launcher = launcherWatchOf({
    boundMs: BOUND_MS,
    endWithin: (ms: number): void => {
      did.push(`bound ${ms}`);
    },
    endChildren: (): void => {
      did.push("agents ended");
    },
    log: (line: string): void => {
      did.push(line);
    },
    parent: held.parent,
  });
  expect(launcher.isGone()).toBe(false);
  expect(did).toEqual([]);
  held.die();
  // Nothing was waited for: all of it is done by the time the death was told.
  expect(launcher.isGone()).toBe(true);
  expect(did).toEqual([
    "agents ended",
    "seatd-pipe: the launcher is gone; closing the session",
    `bound ${BOUND_MS}`,
  ]);
  await launcher.closing;
});

test("a translator no launcher started watches nothing: its session is never closed for one", async () => {
  const held = heldWatch();
  const did: string[] = [];
  const launcher = launcherWatchOf({
    boundMs: undefined,
    endWithin: (): void => {
      did.push("bound");
    },
    endChildren: (): void => {
      did.push("agents ended");
    },
    log: (): void => undefined,
    parent: held.parent,
  });
  held.die();
  let hasSettled = false;
  const mark = (): void => {
    hasSettled = true;
  };
  launcher.closing.then(mark, mark);
  await Bun.sleep(SETTLE_MS);
  expect(hasSettled).toBe(false);
  expect(launcher.isGone()).toBe(false);
  expect(did).toEqual([]);
});

test("what the session writes reaches the launcher while it lives, and nothing is written once it is gone", () => {
  const held = heldWatch();
  const written: JsonRecord[] = [];
  const launcher = launcherWatchOf({
    boundMs: BOUND_MS,
    endWithin: (): void => undefined,
    endChildren: (): void => undefined,
    log: (): void => undefined,
    parent: held.parent,
  });
  const writeLine = (line: JsonRecord): void => {
    written.push(line);
  };
  const edges = edgesBehind({ writeLine }, launcher);
  edges.writeLine({ type: "control_response", id: "before" });
  expect(edges.isLauncherGone()).toBe(false);

  held.die();
  // A reply still on its way when the launcher died, to a request it made while it lived.
  edges.writeLine({ type: "control_response", id: "late" });
  expect(edges.isLauncherGone()).toBe(true);
  expect(written).toEqual([{ type: "control_response", id: "before" }]);
});
