import { expect, test } from "bun:test";
import fc from "fast-check";
import { launchIdentityOf } from "./acp-launch-identity.policy.ts";

const PID = fc.integer({ min: 2, max: 65_535 });
/** A start as each host's shim writes it: Linux's clock ticks, and the UTC ctime second `ps` prints on macOS. */
const STARTS: readonly string[] = ["48211937", "Sat Nov 21 16:22:33 2026", "Sun Nov  1 03:04:05 2026"];
const START = fc.constantFrom(...STARTS);

test("an invocation identifies a process only when exactly one whole arrival was published", () => {
  fc.assert(
    fc.property(PID, START, fc.array(PID, { minLength: 1 }), (pid, start, others) => {
      const first = `v1 ${pid} ${start}\n`;
      const more = others.map((next) => `v1 ${next} ${start}\n`).join("");
      expect(launchIdentityOf(first)).toEqual({ kind: "one", pid, start });
      expect(launchIdentityOf(first + first).kind).toBe("ambiguous");
      expect(launchIdentityOf(`${first}v1 ${pid}`).kind).toBe("ambiguous");
      expect(launchIdentityOf(first + more).kind).toBe("ambiguous");
    }),
  );
});

test("the blanks `ps` pads a start with are not part of it", () => {
  expect(launchIdentityOf("v1 7  Sat Nov 21 16:22:33 2026 \n")).toEqual({
    kind: "one",
    pid: 7,
    start: "Sat Nov 21 16:22:33 2026",
  });
});

/** One digit more than a start is ever written in (`@seatd/host/process-start`). */
const DIGITS_PAST_A_START = 33;

test.each([
  "",
  "v1 1 42\n",
  "v1 -7 42\n",
  "v1 7\n",
  "v1 7 \n",
  "v1 7 0\n",
  "v1 7 today\n",
  "v1 7 Sat Nov 21 2026\n",
  `v1 7 ${"9".repeat(DIGITS_PAST_A_START)}\n`,
  "v1 7 42",
  "v1\n",
  "-7 42\n",
  "7\n",
])("an incomplete or invalid arrival owns no signal (%j)", (record) =>
  expect(launchIdentityOf(record).kind).toBe("unidentified"),
);

test("an arrival with no version is a launch of an older build, never a process, whatever it names", () => {
  fc.assert(
    fc.property(PID, START, (pid, start) => {
      // What the shim of an earlier build wrote: the same pid and start, and no version before them.
      expect(launchIdentityOf(`${pid} ${start}\n`)).toEqual({ kind: "unversioned" });
    }),
  );
});

test.each([
  // An earlier build's macOS shim wrote the start in epoch seconds, which reads like a Linux start in clock ticks.
  "7 1767000000\n",
  "7 today\n",
  "v2 7 48211937\n",
  "v0 7 Sat Nov 21 16:22:33 2026\n",
])("an arrival of a version this build does not read names no process (%j)", (record) =>
  expect(launchIdentityOf(record)).toEqual({ kind: "unversioned" }),
);
