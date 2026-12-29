import type { ProcessFact } from "@seatd/host/process-facts.port";
import { type ProcessStart, parseProcessStart } from "@seatd/host/process-start";

export function processStart(count: number): ProcessStart {
  const start = parseProcessStart(String(count));
  if (start === undefined) {
    throw new Error(`no start ${count}`);
  }
  return start;
}

/** A sleeping process of a scripted table: no terminal, and a group of its own. */
export function sleepingFact(
  pid: number,
  options: { readonly parent: number; readonly start: number; readonly cpuTicks?: number },
): ProcessFact {
  return {
    pid,
    start: processStart(options.start),
    parent: options.parent,
    group: pid,
    terminal: 0,
    foregroundGroup: 0,
    isSessionLeader: false,
    run: "sleeping",
    cpuTicks: options.cpuTicks ?? 0,
    command: "process",
  };
}
