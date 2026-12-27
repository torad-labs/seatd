import { expect, test } from "bun:test";
import { SESSION_ID_RULE, sessionIdRefusal } from "./session-id.policy.ts";

// Declaration and restart tests cover the accepted IDs, refusal and lack of side effects.
// These are the distinct diagnostics a caller can act on.
test("a rejected session ID explains whether it looks like a flag, a control or an unsafe path", () => {
  expect(sessionIdRefusal("-flag")).toBe("session id must not start with -");
  expect(sessionIdRefusal("bad\u0000id")).toBe("session id contains control characters");
  for (const path of ["../outside", "a/b", ".hidden", " padded", "name with space"]) {
    expect(sessionIdRefusal(path), path).toBe(SESSION_ID_RULE);
  }
});
