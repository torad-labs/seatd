import { expect, test } from "bun:test";
import { type AgyChild, createAgyChildren } from "./acp-agy-children.adapter.ts";

/*
 * The `agy` processes a translator holds until it has seen each exit, and ends all at once when its launcher dies.
 * A child here is the part of a spawned process the holder uses: its end and its kill.
 */

interface Child extends AgyChild {
  readonly signals: string[];
  exit(): Promise<void>;
}

interface ChildOptions {
  /** What happens when it is killed, besides the signal being noted. */
  kill?(): void;
  /** It exits when it is killed, as the system ends a process that is sent SIGKILL. */
  readonly isGoneWhenKilled?: boolean;
}

function childOf(options: ChildOptions = {}): Child {
  const exited = Promise.withResolvers<void>();
  const signals: string[] = [];
  return {
    exited: exited.promise,
    signals,
    kill: (signal: "SIGKILL"): void => {
      signals.push(signal);
      options.kill?.();
      if (options.isGoneWhenKilled === true) {
        exited.resolve();
      }
    },
    exit: async (): Promise<void> => {
      exited.resolve();
      await exited.promise;
      // The holder hears of the exit in a turn of its own.
      await Promise.resolve();
    },
  };
}

test("a child is held from its start until its exit is seen, whatever became of its connection", async () => {
  const children = createAgyChildren((): void => undefined);
  const opening = childOf();
  const closing = childOf();
  children.own(opening);
  children.own(closing);
  expect(children.held()).toBe(2);
  await closing.exit();
  expect(children.held()).toBe(1);
  await opening.exit();
  expect(children.held()).toBe(0);
});

test("ending kills every child not yet seen to exit, once each, and never one that has exited", async () => {
  const children = createAgyChildren((): void => undefined);
  const exited = childOf();
  const opening = childOf();
  const closing = childOf();
  for (const child of [exited, opening, closing]) {
    children.own(child);
  }
  await exited.exit();
  children.endAll();
  expect(exited.signals).toEqual([]);
  expect(opening.signals).toEqual(["SIGKILL"]);
  expect(closing.signals).toEqual(["SIGKILL"]);
});

test("a child that cannot be signalled is said, and the others are ended all the same", () => {
  const lines: string[] = [];
  const children = createAgyChildren((line: string): void => {
    lines.push(line);
  });
  const refusing = childOf({
    kill: (): void => {
      throw new Error("no such process");
    },
  });
  const other = childOf();
  children.own(refusing);
  children.own(other);
  children.endAll();
  expect(other.signals).toEqual(["SIGKILL"]);
  expect(lines).toEqual(["seatd-pipe: an agent process could not be ended (no such process)"]);
});

test("no child may be started once they were ended, and any may before", () => {
  const children = createAgyChildren((): void => undefined);
  expect(children.mayStart()).toBe(true);
  children.endAll();
  expect(children.mayStart()).toBe(false);
});

/** Longer than the grace the tests give, so a kill the grace was to send has been sent. */
const GRACE_MS = 20;
const PAST_GRACE_MS = 60;

test("settling waits until each child is seen to exit, and kills none that goes within the grace", async () => {
  const children = createAgyChildren((): void => undefined);
  const first = childOf();
  const second = childOf();
  children.own(first);
  children.own(second);
  let isSettled = false;
  const settled = children.settle(PAST_GRACE_MS).then((): void => {
    isSettled = true;
  });
  await first.exit();
  expect(isSettled).toBe(false);
  await second.exit();
  await settled;
  expect([...first.signals, ...second.signals]).toEqual([]);
  // The translator is ending: nothing is started behind the wait.
  expect(children.mayStart()).toBe(false);
});

test("a child that outstays the grace is killed, and settling ends when it is gone", async () => {
  const children = createAgyChildren((): void => undefined);
  const deaf = childOf();
  const killed = childOf({ isGoneWhenKilled: true });
  children.own(deaf);
  children.own(killed);
  let isSettled = false;
  const settled = children.settle(GRACE_MS).then((): void => {
    isSettled = true;
  });
  await Bun.sleep(PAST_GRACE_MS);
  expect(killed.signals).toEqual(["SIGKILL"]);
  expect(deaf.signals).toEqual(["SIGKILL"]);
  // One whose exit is not seen yet still holds the wait.
  expect(isSettled).toBe(false);
  await deaf.exit();
  await settled;
});

test("with no child held, settling is done at once", async () => {
  const children = createAgyChildren((): void => undefined);
  await children.settle(PAST_GRACE_MS);
  expect(children.held()).toBe(0);
});
