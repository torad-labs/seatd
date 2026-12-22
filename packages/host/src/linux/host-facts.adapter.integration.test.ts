import { afterAll, describe, expect, test } from "../_linux-tests.ts";
import { testsOn } from "../_platform-tests.ts";
import { hostFactsContract } from "../host-facts.contract.ts";
import { createLinuxHostFacts, type LinuxHostFiles } from "./host-facts.adapter.ts";

testsOn("linux", () => {
  hostFactsContract("Linux, over /proc and /etc", () => createLinuxHostFacts());

  test("this kernel says how much memory is still available, some of the machine's and never more than it has", () => {
    const facts = createLinuxHostFacts();
    const available = facts.availableMemoryBytes();
    expect(available).toBeGreaterThan(0);
    expect(available).toBeLessThanOrEqual(facts.memoryBytes() ?? 0);
  });
});

/* What only Linux's reader can get wrong, over files this test writes. */

const KIBIBYTE = 1024;
const MEM_TOTAL_KIBIBYTES = 65_536;
const MEM_FREE_KIBIBYTES = 1024;
const MEM_AVAILABLE_KIBIBYTES = 32_768;
/** The facts written as files; the pid namespace is a link. */
const WRITTEN_FACTS: readonly ("meminfo" | "bootId" | "machineId")[] = ["meminfo", "bootId", "machineId"];
const folder = `/tmp/seatd-host-facts-${crypto.randomUUID()}`;

afterAll(async () => {
  await Bun.spawn(["rm", "-rf", "--", folder]).exited;
});

/** Files laid out as Linux's, holding what each case writes; a fact not written is a missing file. */
async function filesHolding(written: Partial<Record<keyof LinuxHostFiles, string>>): Promise<LinuxHostFiles> {
  const own = `${folder}/${crypto.randomUUID()}`;
  const files: LinuxHostFiles = {
    meminfo: `${own}/meminfo`,
    bootId: `${own}/boot_id`,
    machineId: `${own}/machine-id`,
    pidNamespace: `${own}/pid`,
  };
  await Bun.write(`${own}/.made`, "");
  for (const fact of WRITTEN_FACTS) {
    const text = written[fact];
    if (text !== undefined) {
      await Bun.write(files[fact], text);
    }
  }
  if (written.pidNamespace !== undefined) {
    await Bun.spawn(["ln", "-s", written.pidNamespace, files.pidNamespace]).exited;
  }
  return files;
}

describe("Linux's host facts, over written files", () => {
  test("memory is MemTotal, read in kibibytes and answered in bytes", async () => {
    const files = await filesHolding({
      meminfo: `MemTotal:       ${MEM_TOTAL_KIBIBYTES} kB\nMemFree: 1 kB\n`,
    });
    expect(createLinuxHostFacts(files).memoryBytes()).toBe(MEM_TOTAL_KIBIBYTES * KIBIBYTE);
  });

  test("the memory still available is the kernel's MemAvailable, not MemFree, read anew at each call", async () => {
    const files = await filesHolding({
      meminfo: `MemTotal: ${MEM_TOTAL_KIBIBYTES} kB\nMemFree: ${MEM_FREE_KIBIBYTES} kB\nMemAvailable:   ${MEM_AVAILABLE_KIBIBYTES} kB\n`,
    });
    const facts = createLinuxHostFacts(files);
    expect(facts.availableMemoryBytes()).toBe(MEM_AVAILABLE_KIBIBYTES * KIBIBYTE);
    await Bun.write(files.meminfo, `MemAvailable: ${MEM_FREE_KIBIBYTES} kB\n`);
    expect(facts.availableMemoryBytes()).toBe(MEM_FREE_KIBIBYTES * KIBIBYTE);
  });

  test("a kernel that says no MemAvailable gives no figure, and MemFree never stands in for it", async () => {
    const files = await filesHolding({
      meminfo: `MemTotal: ${MEM_TOTAL_KIBIBYTES} kB\nMemFree: ${MEM_FREE_KIBIBYTES} kB\n`,
    });
    expect(createLinuxHostFacts(files).availableMemoryBytes()).toBeUndefined();
    expect(createLinuxHostFacts(await filesHolding({})).availableMemoryBytes()).toBeUndefined();
  });

  test("the pid space is linux, the machine's id and the namespace's link, as Claude Code writes it", async () => {
    const files = await filesHolding({ machineId: "0123abcd\n", pidNamespace: "pid:[4026531836]" });
    expect(createLinuxHostFacts(files).pidDomain()).toBe("linux:0123abcd:pid:[4026531836]");
  });

  test("the boot is boot_id, trimmed", async () => {
    const files = await filesHolding({ bootId: "  4f3c-boot\n" });
    expect(createLinuxHostFacts(files).bootId()).toBe("4f3c-boot");
  });

  test("a missing, empty or totalless file is a fact the host does not give", async () => {
    const facts = createLinuxHostFacts(await filesHolding({ meminfo: "MemFree: 1024 kB\n", bootId: "\n" }));
    expect([facts.memoryBytes(), facts.bootId(), facts.pidDomain()]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});
