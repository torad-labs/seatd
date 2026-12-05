import { expect, test } from "bun:test";
import fc from "fast-check";
import { launchIdentityOf } from "./acp-launch-identity.policy.ts";

const SECOND = 1000;
const LAUNCH_SECOND = 1234;
const PID = fc.integer({ min: 2, max: 65_535 });

test("an invocation identifies a process only when exactly one whole arrival was published", () => {
  fc.assert(
    fc.property(PID, fc.array(PID, { minLength: 1 }), (pid, others) => {
      const first = `${pid} ${LAUNCH_SECOND}\n`;
      const more = others.map((next) => `${next} ${LAUNCH_SECOND}\n`).join("");
      expect(launchIdentityOf(first)).toEqual({ kind: "one", pid, atMs: LAUNCH_SECOND * SECOND });
      expect(launchIdentityOf(first + first).kind).toBe("ambiguous");
      expect(launchIdentityOf(`${first}${pid}`).kind).toBe("ambiguous");
      expect(launchIdentityOf(first + more).kind).toBe("ambiguous");
    }),
  );
});

test.each(["", "1 42\n", "-7 42\n", "7 0\n", "7 today\n", "7 999999999999999999\n", "7 42"])(
  "an incomplete or invalid arrival owns no signal (%j)",
  (record) => expect(launchIdentityOf(record).kind).toBe("unidentified"),
);
