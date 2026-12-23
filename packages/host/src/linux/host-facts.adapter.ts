import { readFileSync, readlinkSync } from "node:fs";
import type { HostFacts } from "../host-facts.port.ts";
import { codeOf } from "./proc-root.ts";

/*
 * Linux's facts about the machine (.dev/plans/macos-support, milestone 05): its memory, all of it and what is
 * available, from /proc/meminfo, the boot's identity from the kernel's boot_id, and the pid space as Claude Code writes
 * it in its session records, `linux:<machine-id>:<the link /proc/self/ns/pid names>`. A file that cannot be read is a
 * fact the host did not give.
 */

const KIBIBYTE = 1024;
const TOTAL_LINE = /^MemTotal:\s+(?<kibibytes>\d+) kB$/mu;
/** The kernel's own estimate, since Linux 3.14; an older kernel has no such line, and nothing stands in for it. */
const AVAILABLE_LINE = /^MemAvailable:\s+(?<kibibytes>\d+) kB$/mu;
const UNREADABLE_FILE_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "ENOTDIR",
  "EISDIR",
]);
const UNREADABLE_LINK_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "ENOTDIR",
  "EINVAL",
]);

const LINUX_HOST_FILES: LinuxHostFiles = {
  meminfo: "/proc/meminfo",
  bootId: "/proc/sys/kernel/random/boot_id",
  machineId: "/etc/machine-id",
  pidNamespace: "/proc/self/ns/pid",
};

function textOf(path: string): string | undefined {
  try {
    const text = readFileSync(path, "utf8").trim();
    if (text.length > 0) {
      return text;
    }
  } catch (error) {
    const code = codeOf(error);
    if (code !== undefined && UNREADABLE_FILE_CODES.has(code)) {
      return undefined;
    }
    throw error;
  }
  return undefined;
}

function linkOf(path: string): string | undefined {
  try {
    return readlinkSync(path);
  } catch (error) {
    const code = codeOf(error);
    if (code !== undefined && UNREADABLE_LINK_CODES.has(code)) {
      return undefined;
    }
    throw error;
  }
}

/** The bytes one of /proc/meminfo's lines says, or undefined when the file or the line is not there. */
function meminfoBytes(path: string, line: RegExp): number | undefined {
  const kibibytes = line.exec(textOf(path) ?? "")?.groups?.kibibytes;
  if (kibibytes === undefined) {
    return undefined;
  }
  return Number(kibibytes) * KIBIBYTE;
}

/** Where each fact is read; a test points them at files of its own. */
export interface LinuxHostFiles {
  readonly meminfo: string;
  readonly bootId: string;
  readonly machineId: string;
  readonly pidNamespace: string;
}

export function createLinuxHostFacts(files: LinuxHostFiles = LINUX_HOST_FILES): HostFacts {
  return {
    memoryBytes: (): number | undefined => meminfoBytes(files.meminfo, TOTAL_LINE),
    availableMemoryBytes: (): number | undefined => meminfoBytes(files.meminfo, AVAILABLE_LINE),
    bootId: (): string | undefined => textOf(files.bootId),
    pidDomain: (): string | undefined => {
      const machine = textOf(files.machineId);
      const namespace = linkOf(files.pidNamespace);
      if (machine === undefined || namespace === undefined) {
        return undefined;
      }
      return `linux:${machine}:${namespace}`;
    },
  };
}
