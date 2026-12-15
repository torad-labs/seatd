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

function childOf(kill?: () => void): Child {
  const exited = Promise.withResolvers<void>();
  const signals: string[] = [];
  return {
    exited: exited.promise,
    signals,
    kill: (signal: "SIGKILL"): void => {
      signals.push(signal);
      kill?.();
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
  const refusing = childOf((): void => {
    throw new Error("no such process");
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
