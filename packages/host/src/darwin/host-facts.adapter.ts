import type { HostFacts } from "../host-facts.port.ts";
import { sysctlByName } from "./libsystem.ts";

/*
 * macOS's facts about the machine (.dev/plans/macos-support, milestone 12), read through sysctl: the memory from
 * `hw.memsize`, an unsigned 64-bit count of bytes, and the boot's identity from `kern.bootsessionuuid`, a UUID the
 * kernel makes at each boot. Not `kern.boottime`, which moves when the clock is set: a boot identity that changed
 * inside one boot would make the next daemon restore seats that nothing ended. The pid space is "darwin", the constant
 * Claude Code writes as `pidDomain` in its session records on a Mac (read by milestone 09 from Claude Code 2.1.328's
 * darwin build; Linux's form is `linux:<machine-id>:<pid namespace>`): a Mac has one pid space. A sysctl that cannot
 * be read is a fact the host did not give. Nor is the memory still available: macOS reports page counts by queue
 * and how hard memory is pressed, not an estimate in bytes of what programs can still be given as Linux's
 * `MemAvailable` is, so a figure made of those counts would be this adapter's guess, not the host's.
 */

const PID_DOMAIN = "darwin";
const U64_BYTES = 8;

const DARWIN_HOST_SYSCTLS: DarwinHostSysctls = { memory: "hw.memsize", boot: "kern.bootsessionuuid" };

function memoryOf(name: string): number | undefined {
  const read = sysctlByName(name);
  if (!read.ok || read.value.byteLength !== U64_BYTES) {
    return undefined;
  }
  const bytes = new DataView(read.value.buffer, read.value.byteOffset).getBigUint64(0, true);
  if (bytes === 0n || bytes > BigInt(Number.MAX_SAFE_INTEGER)) {
    return undefined;
  }
  return Number(bytes);
}

/** A string sysctl, up to its NUL and trimmed, or undefined when it is missing or empty. */
function textOf(name: string): string | undefined {
  const read = sysctlByName(name);
  if (!read.ok) {
    return undefined;
  }
  const end = read.value.indexOf(0);
  let bytes = read.value;
  if (end >= 0) {
    bytes = read.value.subarray(0, end);
  }
  const text = new TextDecoder().decode(bytes).trim();
  if (text.length === 0) {
    return undefined;
  }
  return text;
}

/** The sysctl names each fact is read under; a test points one at a name the kernel does not have. */
export interface DarwinHostSysctls {
  readonly memory: string;
  readonly boot: string;
}

export function createDarwinHostFacts(sysctls: DarwinHostSysctls = DARWIN_HOST_SYSCTLS): HostFacts {
  return {
    memoryBytes: (): number | undefined => memoryOf(sysctls.memory),
    availableMemoryBytes: (): undefined => undefined,
    bootId: (): string | undefined => textOf(sysctls.boot),
    pidDomain: (): string | undefined => PID_DOMAIN,
  };
}
