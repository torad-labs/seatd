import type { Read } from "../process-facts.port.ts";
import { isTaskEnded, TASKALLINFO_BYTES, type TaskAllInfo, taskAllInfoOf } from "./proc-info.ts";

/**
 * What `length` bytes of a `proc_taskallinfo` say of a live process: its task, or absent for one that has ended or is
 * ending (`isEnded`), or unreadable for a structure of another size. The libproc reads the port promises say one
 * thing through an exit ask this first: a process's fact and its children, and the lists of a terminal's and of a
 * user's live processes. `threads`, `use`, the open files and paths, the environment and the layout check do not.
 */
function taskIn(read: { readonly bytes: Uint8Array; readonly length: number }): Read<TaskAllInfo> {
  if (read.length !== TASKALLINFO_BYTES) {
    return {
      kind: "unreadable",
      reason: `proc_taskallinfo is ${read.length} bytes, not ${TASKALLINFO_BYTES}`,
    };
  }
  const task = taskAllInfoOf(read.bytes);
  if (isTaskEnded(task)) {
    return { kind: "absent" };
  }
  return { kind: "known", value: task };
}

export { taskIn };
