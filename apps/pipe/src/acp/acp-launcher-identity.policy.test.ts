import { expect, test } from "bun:test";
import type { ProcessIdentity, Read } from "@seatd/host/process-facts.port";
import { parseProcessStart } from "@seatd/host/process-start";
import {
  launcherFlagsOf,
  launcherLifeOf,
  launcherOfWord,
  launcherSaidOf,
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

test("a launcher lives only for its own pid lifetime; a failed read is not proof of death", () => {
  expect(launcherLifeOf(LAUNCHER, known("9000001"))).toBe("alive");
  expect(launcherLifeOf(LAUNCHER, known("9000002"))).toBe("gone");
  expect(launcherLifeOf(LAUNCHER, { kind: "absent" })).toBe("gone");
  expect(launcherLifeOf(LAUNCHER, { kind: "unreadable", reason: "the host did not answer" })).toBe("unread");
});

test("a partial, noncanonical or out-of-range pid and start cannot name a launcher", () => {
  const invalid = [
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
  ];
  for (const word of invalid) {
    expect(launcherOfWord(word), `word: ${JSON.stringify(word)}`).toBeUndefined();
  }
});

const SELF = "--agy-launcher";
const SUCCEEDS = "--agy-succeeds";

test("what a launcher says is used only when it says one thing, and what cannot be used is told apart from what was never said", () => {
  for (const [selves, conversations, launcher, succeeds, unsettled] of [
    [["4141.9000001"], ["session-a"], LAUNCHER, "session-a", []],
    [undefined, undefined, undefined, undefined, []],
    [["4141.9000001", "4141.9000001"], ["session-a", "session-a"], LAUNCHER, "session-a", []],
    // Two launchers, or two conversations, were said by nobody a translator can believe.
    [["4141.9000001", "5151.9000001"], ["session-a", "session-b"], undefined, undefined, [SELF, SUCCEEDS]],
    [["4141.9000001"], ["session-a", "session-b"], LAUNCHER, undefined, [SUCCEEDS]],
    [["soon"], [""], undefined, undefined, [SELF, SUCCEEDS]],
    [["  "], ["", "session-a"], undefined, undefined, [SELF, SUCCEEDS]],
  ] as const) {
    const values = new Map<string, readonly string[]>();
    if (selves !== undefined) {
      values.set(SELF, selves);
    }
    if (conversations !== undefined) {
      values.set(SUCCEEDS, conversations);
    }
    const label = JSON.stringify([selves, conversations]);
    expect(launcherSaidOf(values), label).toEqual({ launcher, succeeds, unsettled: [...unsettled] });
  }
});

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
