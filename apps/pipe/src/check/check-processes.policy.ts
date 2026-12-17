/*
 * The processes a check run started, read from `ps`: the translator and everything under it, the agent's commands
 * included. A process is known by its pid and its command line together, so a pid the system gave to another
 * program after one of ours ended is never taken for ours.
 */

const PS_ROW = /^\s*(?<pid>\d+)\s+(?<ppid>\d+)\s?(?<args>.*)$/u;

interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly args: string;
}

/** The rows of `ps -A -ww -o pid=,ppid=,args=`. */
function processRowsOf(text: string): readonly ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split("\n")) {
    const groups = PS_ROW.exec(line)?.groups;
    if (groups?.pid !== undefined && groups.ppid !== undefined) {
      rows.push({ pid: Number(groups.pid), ppid: Number(groups.ppid), args: groups.args ?? "" });
    }
  }
  return rows;
}

/** Every process under `rootPid`, at any depth, as the table shows them. */
function descendantsOf(rows: readonly ProcessRow[], rootPid: number): readonly ProcessRow[] {
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    const siblings = children.get(row.ppid) ?? [];
    siblings.push(row);
    children.set(row.ppid, siblings);
  }
  const found: ProcessRow[] = [];
  const pending = [rootPid];
  for (let parent = pending.pop(); parent !== undefined; parent = pending.pop()) {
    for (const child of children.get(parent) ?? []) {
      if (!found.some((known) => known.pid === child.pid)) {
        found.push(child);
        pending.push(child.pid);
      }
    }
  }
  return found;
}

/** The ones of `known` the table still shows running the same command line. */
function stillRunning(rows: readonly ProcessRow[], known: readonly ProcessRow[]): readonly ProcessRow[] {
  return known.filter((entry) => rows.some((row) => row.pid === entry.pid && row.args === entry.args));
}

export type { ProcessRow };
export { descendantsOf, processRowsOf, stillRunning };
