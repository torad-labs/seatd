import type { SpawnOrder } from "./terminal.types.ts";
import type { MemoryTerminal, MemoryTerminalLauncher } from "./terminal-launcher.memory.ts";
import type { TerminalTable } from "./terminal-table.service.ts";

/* What the terminal table's tests share: one spawn order, and terminals started by it in memory. */

export const ORDER: SpawnOrder = {
  argv: ["sh", "-c", "cat"],
  cwd: "/tmp",
  env: Object.fromEntries([["HOME", "/tmp"]]),
  size: { cols: 80, rows: 24 },
  terminalName: "xterm-256color",
  tag: { seat: "alpha" },
};

/** Spawns `ORDER` in the table and gives its id with the memory terminal it started. */
export async function spawned(rig: {
  readonly launcher: MemoryTerminalLauncher;
  readonly table: TerminalTable;
}): Promise<{ readonly id: number; readonly terminal: MemoryTerminal }> {
  const started = await rig.table.spawn(ORDER);
  if (!started.ok) {
    throw new Error(started.error.reason);
  }
  const terminal = rig.launcher.launched.at(-1);
  if (terminal === undefined) {
    throw new Error("nothing was launched");
  }
  return { id: started.value.id, terminal };
}

/** Lets the process's exit, which settles a promise, reach the table. */
export async function nextTurn(): Promise<void> {
  await Promise.resolve();
}
