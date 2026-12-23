import { expect, test } from "bun:test";
import { CWD, parse } from "./_command-line-fixtures.ts";
import { examplesOf, quickStartExamples } from "./help-examples.policy.ts";

test("the quick start makes a shell seat, types a line into it with Enter, reads it, and stops it", () => {
  const steps = quickStartExamples();
  const [type, withEnter] = examplesOf("type");
  expect(type?.text).toBe("seatd type demo 'echo hello'");
  expect(steps[1]).toEqual(withEnter);
  const lines = steps.map((example) => parse(...example.argv));
  expect(lines).toMatchObject([
    {
      kind: "run",
      command: { name: "start", request: { seat: "demo", provider: "bash", workDir: CWD } },
    },
    {
      kind: "run",
      command: { name: "type", seat: "demo", isEnter: true, text: { kind: "words", text: "echo hello" } },
    },
    { kind: "run", command: { name: "readScreen", seat: "demo" } },
    { kind: "run", command: { name: "stop", seat: "demo" } },
  ]);
});
