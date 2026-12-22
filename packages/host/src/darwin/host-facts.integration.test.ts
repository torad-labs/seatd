import { describe, expect, test } from "../_darwin-tests.ts";
import { testsOn } from "../_platform-tests.ts";
import { hostFactsContract } from "../host-facts.contract.ts";
import { createDarwinHostFacts } from "./host-facts.adapter.ts";

testsOn("darwin", () => {
  hostFactsContract("macOS, over sysctl", () => createDarwinHostFacts());
});

/* What only macOS's reader can get wrong, against the kernel and against what other programs read from it. */

const UUID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/u;
const FACTS_MODULE = `${import.meta.dir}/host-facts.adapter.ts`;

async function printed(argv: readonly string[]): Promise<string> {
  const child = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const [text] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return text.trim();
}

describe("macOS's host facts", () => {
  test("memory is hw.memsize, as sysctl(8) prints it", async () => {
    expect(String(createDarwinHostFacts().memoryBytes())).toBe(await printed(["sysctl", "-n", "hw.memsize"]));
  });

  test("the memory still available is a figure macOS does not give, so none is made up", () => {
    expect(createDarwinHostFacts().availableMemoryBytes()).toBeUndefined();
  });

  test("the boot is kern.bootsessionuuid, a UUID without its NUL, the same in another process", async () => {
    const boot = createDarwinHostFacts().bootId();
    expect(boot).toMatch(UUID);
    expect(boot).toBe(await printed(["sysctl", "-n", "kern.bootsessionuuid"]));
    const script = `const { createDarwinHostFacts } = await import(${JSON.stringify(FACTS_MODULE)}); console.log(createDarwinHostFacts().bootId());`;
    expect(boot).toBe(await printed([process.execPath, "-e", script]));
  });

  test("the pid space is darwin, the form Claude Code writes in its session records on a Mac", () => {
    expect(createDarwinHostFacts().pidDomain()).toBe("darwin");
  });

  test("a sysctl the kernel does not have, or one of another width, is a fact the host does not give", () => {
    const facts = createDarwinHostFacts({ memory: "hw.ncpu", boot: "kern.seatd-no-such-name" });
    expect([facts.memoryBytes(), facts.bootId()]).toEqual([undefined, undefined]);
    const missing = createDarwinHostFacts({ memory: "hw.seatd-no-such-name", boot: "kern.ostype" });
    expect([missing.memoryBytes(), missing.bootId()]).toEqual([undefined, "Darwin"]);
  });
});
