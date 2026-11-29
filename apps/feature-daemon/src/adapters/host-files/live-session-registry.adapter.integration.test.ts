import { expect, test } from "bun:test";
import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { createDarwinProcessFacts } from "@seatd/host/darwin/process-facts.adapter";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { SessionRegistryLayout } from "#features/harnesses/harness.types.ts";
import { createLiveSessionRegistry } from "./live-session-registry.adapter.ts";

/*
 * Whether a live Claude Code holds a conversation, read from the session record it writes, on the host the test runs
 * on: the record names its process by its start in the form Claude Code writes it there (.dev/plans/macos-support,
 * milestone 09), and a record whose pid now names another life of that pid holds nothing.
 */

const SESSION = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
/** The fields after a stat line's command, where the start is the twentieth (proc(5) field 22). */
const STAT_START = 19;
/** A start no live process of the test has, in each platform's own form. */
const ANOTHER_START = { linux: "1", darwin: "Thu Jan  1 00:00:00 1970" } as const;
/** Claude Code's session registry as its shipped profile names it (default-profiles.json; its own test pins it). */
const CLAUDE_REGISTRY: SessionRegistryLayout = {
  roots: ["~/.claude*/sessions"],
  sessionIdField: "sessionId",
  pidField: "pid",
  procStartField: "procStart",
  procStartForms: ["start", "utc-ctime-seconds"],
};
const LOCALE = "LC_ALL";
const ZONE = "TZ";

/** What Claude Code records as its start on Linux: field 22 of its stat line. */
async function linuxRecordedStart(pid: number): Promise<string> {
  const line = await Bun.file(`/proc/${pid}/stat`).text();
  return line.slice(line.lastIndexOf(") ") + 2).split(" ")[STAT_START] ?? "";
}

/** What Claude Code records as its start on macOS: `LC_ALL=C TZ=UTC ps -o lstart= -p <pid>`, trimmed. */
async function darwinRecordedStart(pid: number): Promise<string> {
  const ps = Bun.spawn(["ps", "-o", "lstart=", "-p", String(pid)], {
    env: { ...Bun.env, [LOCALE]: "C", [ZONE]: "UTC" },
    stdout: "pipe",
    stderr: "ignore",
  });
  const printed = await new Response(ps.stdout).text();
  await ps.exited;
  return printed.trim();
}

/** This host's process reads, made when a test runs, never when the file loads. */
function hostFacts(): ProcessFacts {
  return ofThisPlatform({ linux: createLinuxProcessFacts, darwin: createDarwinProcessFacts })();
}

/**
 * Asks the registry, over Claude Code's shipped registry layout and a home of the test's own, whether the conversation is held when
 * a live child's record names it with `procStart` (from the child's pid), and ends the child and the home.
 */
async function heldWith(procStartOf: (pid: number) => Promise<string>): Promise<number | undefined> {
  const home = `/tmp/seatd-live-registry-${crypto.randomUUID()}`;
  const child = Bun.spawn(["sleep", "600"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  try {
    const record = { pid: child.pid, sessionId: SESSION, procStart: await procStartOf(child.pid) };
    await Bun.write(`${home}/.claude/sessions/${child.pid}.json`, JSON.stringify(record));
    const registry = createLiveSessionRegistry({
      homeDir: home,
      registryOf: (): SessionRegistryLayout => CLAUDE_REGISTRY,
      facts: hostFacts(),
    });
    return registry.holderOf("claude", SESSION)?.pid;
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    await Bun.spawn(["rm", "-rf", "--", home]).exited;
  }
}

test("a live Claude Code's record, its start written as Claude Code writes it here, holds its conversation", async () => {
  const recorded = ofThisPlatform({ linux: linuxRecordedStart, darwin: darwinRecordedStart });
  let started = 0;
  const held = await heldWith(async (pid: number) => {
    started = pid;
    return await recorded(pid);
  });
  expect(held).toBe(started);
});

test("a record whose pid now names another life of that pid holds nothing", async () => {
  const another = ofThisPlatform(ANOTHER_START);
  expect(await heldWith(() => Promise.resolve(another))).toBeUndefined();
});
