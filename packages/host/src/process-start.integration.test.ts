import { expect, test } from "bun:test";
import { ofThisPlatform } from "./_platform-tests.ts";
import { known } from "./_process-facts-run.ts";
import { createDarwinProcessFacts } from "./darwin/process-facts.adapter.ts";
import { createLinuxProcessFacts } from "./linux/process-facts.adapter.ts";

/** The variables that make ps print in the C locale and in UTC. */
const LOCALE = "LC_ALL";
const ZONE = "TZ";

/** What Claude Code runs on macOS to record a process's start (2.1.175 and 2.1.328 alike), trimmed as it trims it. */
async function psStartOf(pid: number): Promise<string> {
  const ps = Bun.spawn(["ps", "-o", "lstart=", "-p", String(pid)], {
    env: { ...Bun.env, [LOCALE]: "C", [ZONE]: "UTC" },
    stdout: "pipe",
    stderr: "ignore",
  });
  const printed = await new Response(ps.stdout).text();
  await ps.exited;
  return printed.trim();
}

test("a start's UTC ctime form is what ps prints for the process, and its start form is itself", async () => {
  const facts = ofThisPlatform({ linux: createLinuxProcessFacts, darwin: createDarwinProcessFacts })();
  const { start } = known(facts.fact(process.pid));
  expect(known(facts.identity(process.pid)).start).toBe(start);
  expect(facts.startAs(start, "utc-ctime-seconds")).toBe(await psStartOf(process.pid));
  expect(facts.startAs(start, "start")).toBe(start);
});
