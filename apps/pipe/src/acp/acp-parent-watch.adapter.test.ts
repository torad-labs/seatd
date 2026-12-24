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

test("without a named launcher, adoption by init or a subreaper announces loss exactly once", async () => {
  for (const adopter of [1, SUBREAPER]) {
    let parent = LAUNCHER;
    const watch = watchParent({ pollMs: POLL_MS, ppid: (): number => parent });
    const seen = await seenBy(watch);
    expect(seen.count, String(adopter)).toBe(0);
    parent = adopter;
    await Bun.sleep(SETTLE_MS);
    expect(seen.count, String(adopter)).toBe(1);
    watch.stop();
  }
});

test("a missing or replaced launcher at registration is reported synchronously", () => {
  for (const { label, read } of [
    { label: "is no process any more", read: ABSENT },
    { label: "is another life of its pid", read: known(OTHER_START) },
  ]) {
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
    expect(count, label).toBe(1);
    watch.stop();
  }
});

test("a named launcher on a host with no process reads is never seen gone: nothing says it died", async () => {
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
 * nothing; the launcher is read again, and only what the host then says of it decides. The parent's pid is never
 * asked of a launcher that said which process it is: a wrapper between the two may end while the launcher lives.
 */
test("unanswered launcher reads warn once and defer the decision to the first conclusive read, though the wrapper ends", async () => {
  for (const { label, answered, gone } of [
    { label: "that very life", answered: known(START), gone: 0 },
    { label: "another life of its pid", answered: known(OTHER_START), gone: 1 },
    { label: "no such process", answered: ABSENT, gone: 1 },
  ]) {
    let answer: Read<ProcessIdentity> = UNREADABLE;
    let parent = WRAPPER;
    const lines: string[] = [];
    const watch = watchParent({
      pollMs: POLL_MS,
      ppid: (): number => parent,
      launcher: { pid: LAUNCHER, start: START },
      identity: (): Read<ProcessIdentity> => answer,
      log: (line: string): void => {
        lines.push(line);
      },
    });
    const seen = await seenBy(watch);
    parent = SUBREAPER;
    await Bun.sleep(SETTLE_MS);
    // Many reads went unanswered: the launcher is not gone for that, and it was said once.
    expect(seen.count, label).toBe(0);
    expect(lines, label).toEqual([
      "seatd-pipe: the launcher could not be read (the host did not answer); it is not taken for gone, and is read again",
    ]);
    answer = answered;
    await Bun.sleep(SETTLE_MS);
    expect(seen.count, label).toBe(gone);
    expect(lines, label).toHaveLength(1);
    watch.stop();
  }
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

test("launcher loss shuts down agents first, bounds the session and stops all later writes", async () => {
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
  const written: JsonRecord[] = [];
  const edges = edgesBehind(
    {
      writeLine: (line: JsonRecord): void => {
        written.push(line);
      },
    },
    launcher,
  );
  edges.writeLine({ type: "control_response", id: "before" });
  expect(edges.isLauncherGone()).toBe(false);
  expect(launcher.isGone()).toBe(false);
  expect(did).toEqual([]);
  held.die();
  edges.writeLine({ type: "control_response", id: "late" });
  expect(edges.isLauncherGone()).toBe(true);
  expect(written).toEqual([{ type: "control_response", id: "before" }]);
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
