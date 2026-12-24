import { expect, test } from "bun:test";
import { uuidOfUserLine } from "./pipe-open-turn.policy.ts";

/*
 * A user message's uuid is its own top-level field, wherever it sits among the others: a uuid nested in its content
 * names something else, and a withdrawal or an echo matched against that would close or keep the wrong turn.
 */

const OWN = "0d1e2f30-0000-4000-8000-0000000000a1";
const NESTED = "0d1e2f30-0000-4000-8000-0000000000a2";

test("a complete line or a streaming prefix identifies the user only by its top-level uuid", () => {
  const line = `{"type":"user","message":{"role":"user","content":[{"type":"text","uuid":"${NESTED}","text":"a \\"uuid\\":\\"x\\" said"}]},"uuid":"${OWN}"}`;
  expect(uuidOfUserLine(line)).toBe(OWN);
  const head = `{"type":"user","uuid":"${OWN}","message":{"role":"user","content":"a pasted image's first megab`;
  expect(uuidOfUserLine(head)).toBe(OWN);
  expect(uuidOfUserLine(`{"type":"user","message":{"content":"no uuid yet`)).toBeUndefined();
  expect(uuidOfUserLine(undefined)).toBeUndefined();
});
