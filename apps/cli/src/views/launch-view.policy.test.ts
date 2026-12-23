import { expect, test } from "bun:test";
import { clockText } from "./age-text.policy.ts";
import { launchLine } from "./launch-view.policy.ts";

test("the launch line keeps the requester separate from a quoted argv, even when cut", () => {
  const argv = ["/usr/bin/claude", "--print", "it's done", "line one\nline two", "--model=opus", "long…"];
  const full = "/usr/bin/claude --print 'it'\\''s done' $'line one\\nline two' --model=opus 'long…'";
  const launch = { argv, workDir: "/work", startedAt: 0, isArgvCut: false };
  const line = (requester: string | undefined, isArgvCut = false): string =>
    launchLine("b", { launch: { ...launch, requester, isArgvCut }, now: 0 });
  const suffix = `0s ago, at ${clockText(launch.startedAt)}`;
  const uncut = `b runs ${full} in /work · started by`;
  expect(line("host")).toBe(`${uncut} host ${suffix}`);
  expect(line("gym")).toBe(`${uncut} role gym ${suffix}`);
  expect(line(undefined)).toBe(`${uncut} unknown ${suffix}`);
  expect(line("seat:campaign-lead", true)).toBe(
    `b runs ${full} [cut] in /work · started by seat campaign-lead ${suffix}`,
  );
});
