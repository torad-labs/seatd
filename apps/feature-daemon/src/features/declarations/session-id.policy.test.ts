import { describe, expect, test } from "bun:test";
import { SESSION_ID_RULE, sessionIdRefusal } from "./session-id.policy.ts";

interface SessionIdRow {
  readonly name: string;
  readonly sessionId: string | undefined;
  readonly refusal: string | undefined;
}

const ROWS: readonly SessionIdRow[] = [
  { name: "none given is never refused", sessionId: undefined, refusal: undefined },
  { name: "a blank id counts as none given", sessionId: "  ", refusal: undefined },
  {
    name: "a claude UUID is a file name",
    sessionId: "00000000-0000-4000-8000-000000000001",
    refusal: undefined,
  },
  {
    name: "a codex rollout id is a file name",
    sessionId: "01a13432-bddb-7501-9a6b-1221e5206dce",
    refusal: undefined,
  },
  { name: "dots and underscores inside a name are kept", sessionId: "sess_1.a-b", refusal: undefined },
  {
    name: "a path that climbs out of the folder is refused",
    sessionId: "../../../tmp/x",
    refusal: SESSION_ID_RULE,
  },
  { name: "a separator is refused", sessionId: "a/b", refusal: SESSION_ID_RULE },
  { name: "a leading dot is refused", sessionId: ".hidden", refusal: SESSION_ID_RULE },
  { name: "a space is refused", sessionId: "two words", refusal: SESSION_ID_RULE },
  { name: "a leading dash reads as a flag", sessionId: "-flag", refusal: "session id must not start with -" },
  {
    name: "a control character is named as one",
    sessionId: "bad\u0000id",
    refusal: "session id contains control characters",
  },
];

describe("a session id names a file", () => {
  for (const row of ROWS) {
    test(`${row.name}`, () => {
      expect<string | undefined>(sessionIdRefusal(row.sessionId)).toBe(row.refusal);
    });
  }
});
