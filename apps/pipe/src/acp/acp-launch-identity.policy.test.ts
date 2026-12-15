import { expect, test } from "bun:test";
import fc from "fast-check";
import {
  type ArrivalForm,
  arrivalLineOf,
  launchIdentityOf,
  ownFormOf,
} from "./acp-launch-identity.policy.ts";

const PID = fc.integer({ min: 2, max: 65_535 });
/** A start as each host's shim writes it: Linux's clock ticks, macOS's microseconds, and the second `ps` prints. */
/** A start in microseconds since 1970, as macOS keeps one. */
const MICROS = 1_795_278_153_482_913;
const STARTS: readonly { readonly form: ArrivalForm; readonly start: string }[] = [
  { form: "ticks", start: "48211937" },
  { form: "micros", start: String(MICROS) },
  { form: "ctime", start: "Sat Nov 21 16:22:33 2026" },
  { form: "ctime", start: "Sun Nov  1 03:04:05 2026" },
];
const START = fc.constantFrom(...STARTS);

test("an invocation identifies a process only when exactly one whole arrival was published", () => {
  fc.assert(
    fc.property(PID, START, fc.array(PID, { minLength: 1 }), (pid, { form, start }, others) => {
      const first = arrivalLineOf({ pid, form, start });
      const more = others.map((next) => arrivalLineOf({ pid: next, form, start })).join("");
      expect(first).toBe(`v1 ${pid} ${form} ${start}\n`);
      expect(launchIdentityOf(first)).toEqual({ kind: "one", pid, start, form });
      expect(launchIdentityOf(first + first).kind).toBe("ambiguous");
      expect(launchIdentityOf(`${first}v1 ${pid}`).kind).toBe("ambiguous");
      expect(launchIdentityOf(first + more).kind).toBe("ambiguous");
    }),
  );
});

test("the blanks `ps` pads a start with are not part of it", () => {
  expect(launchIdentityOf("v1 7 ctime Sat Nov 21 16:22:33 2026 \n")).toEqual({
    kind: "one",
    pid: 7,
    start: "Sat Nov 21 16:22:33 2026",
    form: "ctime",
  });
});

test.each([
  { platform: "linux", form: "ticks" },
  { platform: "darwin", form: "micros" },
  { platform: "win32", form: undefined },
])(
  "the form $platform writes its own starts in is $form: a second is no host's own",
  ({ platform, form }) => {
    expect(ownFormOf(platform)).toBe(form);
  },
);

/** One digit more than a start is ever written in (`@seatd/host/process-start`). */
const DIGITS_PAST_A_START = 33;

test.each([
  "",
  "v1 1 ticks 42\n",
  "v1 -7 ticks 42\n",
  "v1 7\n",
  "v1 7 \n",
  "v1 7 ticks\n",
  "v1 7 ticks \n",
  "v1 7 ticks 0\n",
  "v1 7 ticks today\n",
  "v1 7 ctime Sat Nov 21 2026\n",
  // A form names what its start must be: a second is no count of ticks, and a count is no second.
  "v1 7 ticks Sat Nov 21 16:22:33 2026\n",
  "v1 7 ctime 48211937\n",
  // A start with no form, as nothing this build writes: which host's count it is, nothing says.
  "v1 7 48211937\n",
  "v1 7 seconds 1767000000\n",
  `v1 7 micros ${"9".repeat(DIGITS_PAST_A_START)}\n`,
  "v1 7 ticks 42",
  "v1\n",
  "-7 42\n",
  "7\n",
])("an incomplete or invalid arrival owns no signal (%j)", (record) =>
  expect(launchIdentityOf(record).kind).toBe("unidentified"),
);

test("an arrival with no version is a launch of an older build, never a process, whatever it names", () => {
  fc.assert(
    fc.property(PID, START, (pid, { start }) => {
      // What the shim of an earlier build wrote: the same pid and start, and no version before them.
      expect(launchIdentityOf(`${pid} ${start}\n`)).toEqual({ kind: "unversioned" });
    }),
  );
});

test.each([
  // An earlier build's macOS shim wrote the start in epoch seconds, which reads like a Linux start in clock ticks.
  "7 1767000000\n",
  "7 today\n",
  "v2 7 ticks 48211937\n",
  "v0 7 Sat Nov 21 16:22:33 2026\n",
])("an arrival of a version this build does not read names no process (%j)", (record) =>
  expect(launchIdentityOf(record)).toEqual({ kind: "unversioned" }),
);
