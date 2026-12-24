import { expect, test } from "bun:test";
import type { ProcessIdentity, Read } from "@seatd/host/process-facts.port";
import { parseProcessStart } from "@seatd/host/process-start";
import {
  launcherFlagsOf,
  launcherLifeOf,
  launcherOfWord,
  launcherSaidOf,
  launcherWordOf,
} from "./acp-launcher-identity.policy.ts";

/*
 * Which process a launcher says it is, and what one read of the host says of that process. A launcher that is taken
 * for alive when it is another life of its pid keeps a translator running with nobody to read it, and lets a
 * conversation be handed on by a process that never ran it; one taken for dead when it lives ends a session in use.
 */

const LAUNCHER = { pid: 4141, start: "9000001" };

function known(start: string): Read<ProcessIdentity> {
  const parsed = parseProcessStart(start);
  if (parsed === undefined) {
    throw new Error(`${start} is no process start`);
  }
  return { kind: "known", value: { pid: LAUNCHER.pid, start: parsed, parent: 1, terminal: 0 } };
}

test.each([
  { label: "that very life of its pid", read: known("9000001"), life: "alive" },
  { label: "another life of its pid", read: known("9000002"), life: "gone" },
  { label: "no such process", read: { kind: "absent" }, life: "gone" },
  { label: "no answer", read: { kind: "unreadable", reason: "the host did not answer" }, life: "unread" },
] as const)("a launcher the host answers for with $label is $life", ({ read, life }) => {
  expect(launcherLifeOf(LAUNCHER, read)).toBe(life);
});

test("what a launcher says of itself is read back as the same pid and start", () => {
  expect(launcherWordOf(LAUNCHER)).toBe("4141.9000001");
  expect(launcherOfWord(launcherWordOf(LAUNCHER))).toEqual(LAUNCHER);
});

test.each([
  undefined,
  "",
  "4141",
  "4141.",
  ".9000001",
  "4141.9000001.7",
  "4141 9000001",
  "0.9000001",
  "1.9000001",
  "-4141.9000001",
  "4141.-9000001",
  "4141.09000001",
  "4141.9e6",
  "4141.9000001\n",
  "99999999999.9000001",
])("a word that is no pid and start names no launcher: %p", (word) => {
  expect(launcherOfWord(word)).toBeUndefined();
});

test.each([
  {
    label: "a launcher and the conversation it succeeds",
    values: [
      ["--agy-launcher", ["4141.9000001"]],
      ["--agy-succeeds", ["session-a"]],
    ],
    said: { launcher: LAUNCHER, succeeds: "session-a", unsettled: [] },
  },
  {
    label: "nothing",
    values: [],
    said: { launcher: undefined, succeeds: undefined, unsettled: [] },
  },
  {
    label: "the same thing twice",
    values: [
      ["--agy-launcher", ["4141.9000001", "4141.9000001"]],
      ["--agy-succeeds", ["session-a", "session-a"]],
    ],
    said: { launcher: LAUNCHER, succeeds: "session-a", unsettled: [] },
  },
  {
    // Two launchers, or two conversations, were said by nobody a translator can believe.
    label: "two different things of each",
    values: [
      ["--agy-launcher", ["4141.9000001", "5151.9000001"]],
      ["--agy-succeeds", ["session-a", "session-b"]],
    ],
    said: { launcher: undefined, succeeds: undefined, unsettled: ["--agy-launcher", "--agy-succeeds"] },
  },
  {
    label: "one launcher, and two conversations it succeeds",
    values: [
      ["--agy-launcher", ["4141.9000001"]],
      ["--agy-succeeds", ["session-a", "session-b"]],
    ],
    said: { launcher: LAUNCHER, succeeds: undefined, unsettled: ["--agy-succeeds"] },
  },
  {
    label: "a launcher that is no pid and start, and a conversation given empty",
    values: [
      ["--agy-launcher", ["soon"]],
      ["--agy-succeeds", [""]],
    ],
    said: { launcher: undefined, succeeds: undefined, unsettled: ["--agy-launcher", "--agy-succeeds"] },
  },
  {
    label: "a launcher given blank, and a conversation given empty and then named",
    values: [
      ["--agy-launcher", ["  "]],
      ["--agy-succeeds", ["", "session-a"]],
    ],
    said: { launcher: undefined, succeeds: undefined, unsettled: ["--agy-launcher", "--agy-succeeds"] },
  },
] as const)(
  "a translator given $label was told just that, and what it cannot use is told apart from what was never said",
  ({ values, said }) => {
    expect(launcherSaidOf(new Map(values.map(([flag, list]) => [flag, [...list]])))).toEqual({
      ...said,
      unsettled: [...said.unsettled],
    });
  },
);

test("a launcher tells a translator itself, and at a clear the conversation left; one that cannot say which process it is says nothing at all", () => {
  expect(launcherFlagsOf({ launcher: LAUNCHER })).toEqual(["--agy-launcher=4141.9000001"]);
  expect(launcherFlagsOf({ launcher: LAUNCHER, succeeds: "session-a" })).toEqual([
    "--agy-launcher=4141.9000001",
    "--agy-succeeds=session-a",
  ]);
  expect(launcherFlagsOf({ launcher: LAUNCHER, succeeds: "" })).toEqual(["--agy-launcher=4141.9000001"]);
  // A conversation is handed on only by a launcher the translator can check.
  expect(launcherFlagsOf({ launcher: undefined, succeeds: "session-a" })).toEqual([]);
});
