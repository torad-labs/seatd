import { messageOf } from "@seatd/protocol/thrown-error";
import type { GroupedScope } from "#features/groups/group-containment.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { isScopeName } from "#kernel/scope-name.ts";
import type { SeatGroup } from "#kernel/seat-group.ts";
import { type CpuTime, cgroupCount, cpuTimeOf } from "./cgroup-files.adapter.ts";
import { groupOfSlice, sliceOfGroup } from "./group-slice-name.ts";

/*
 * What a running group slice uses, read from its cgroup folder: memory.current, cpu.stat and
 * pids.current, and every seat scope in it or in a slice inside it.
 */

/** What a slice's cgroup holds now. */
interface SliceUse extends CpuTime {
  readonly memoryBytes: number;
  readonly tasks: number;
  readonly scopes: readonly GroupedScope[];
}

/** Every seat scope under a slice's cgroup folder, with the group whose slice holds it: the slice's own or one inside. */
async function scopesUnder(
  folder: string,
  group: SeatGroup,
): Promise<Result<readonly GroupedScope[], string>> {
  const found: GroupedScope[] = [];
  try {
    for await (const path of new Bun.Glob("**/*.scope").scan({ cwd: folder, onlyFiles: false })) {
      const segments = path.split("/");
      const scope = segments.at(-1) ?? "";
      const holder = groupOfSlice(segments.at(-2) ?? sliceOfGroup(group));
      if (isScopeName(scope) && holder !== undefined) {
        found.push({ scope, group: holder });
      }
    }
  } catch (scanError) {
    return err(`${folder} cannot be listed: ${messageOf(scanError)}`);
  }
  return ok(found);
}

/** What the running slice of `group` uses, read from its cgroup folder, or why a file of it cannot be read. */
async function readSliceUse(folder: string, group: SeatGroup): Promise<Result<SliceUse, string>> {
  const [memory, cpu, tasks, scopes] = await Promise.all([
    cgroupCount(folder, "memory.current"),
    cpuTimeOf(folder),
    cgroupCount(folder, "pids.current"),
    scopesUnder(folder, group),
  ]);
  if (!memory.ok) {
    return memory;
  }
  if (!cpu.ok) {
    return cpu;
  }
  if (!tasks.ok) {
    return tasks;
  }
  if (!scopes.ok) {
    return scopes;
  }
  return ok({ memoryBytes: memory.value, ...cpu.value, tasks: tasks.value, scopes: scopes.value });
}

export { readSliceUse };
