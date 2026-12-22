import {
  createProcessFactsMemory,
  type MemoryRead,
  type ProcessFactsMemory,
} from "@seatd/host/process-facts.memory";
import { parseProcessStart } from "@seatd/host/process-start";

/*
 * The process tables `seatd upgrade`'s tests give it: a real in-memory table holding one seatd program, never this
 * machine's processes.
 */

const PROGRAM_PID = 4242;

/**
 * A table holding one running seatd program: `seatd-daemon` unless another command is named, holding `database` open,
 * or one whose open files cannot be read.
 */
function seatdProgram(input: {
  readonly holds: string;
  readonly command?: string | undefined;
  readonly isHidden?: boolean | undefined;
}): ProcessFactsMemory {
  const processes = createProcessFactsMemory();
  const unreadable: MemoryRead[] = [];
  if (input.isHidden === true) {
    unreadable.push("openPaths");
  }
  const start = parseProcessStart("1000");
  if (start === undefined) {
    throw new Error("no start");
  }
  processes.put(
    {
      pid: PROGRAM_PID,
      start,
      parent: 1,
      group: PROGRAM_PID,
      terminal: 0,
      foregroundGroup: 0,
      isSessionLeader: false,
      cpuTicks: 0,
      run: "sleeping",
      command: input.command ?? "seatd-daemon",
    },
    {
      openFiles: [{ descriptor: 7, isWritable: true, device: 1n, inode: 2n, path: input.holds }],
      unreadable,
    },
  );
  return processes;
}

export { seatdProgram };
