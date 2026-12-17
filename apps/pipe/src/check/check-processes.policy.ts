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

/**
 * The translator and everything under it, as `rows` show them, only while the row at its pid is still the translator
 * as it was first seen (`root`: the same command line under the same parent). Once that pid names another process,
 * another check's translator from the same build included, what runs under it is a stranger's, so nothing is answered.
 */
function treeOf(rows: readonly ProcessRow[], root: ProcessRow): readonly ProcessRow[] {
  const now = rows.find((row) => row.pid === root.pid);
  if (now === undefined || now.args !== root.args || now.ppid !== root.ppid) {
    return [];
  }
  return [now, ...descendantsOf(rows, root.pid)];
}

/** The ones of `known` the table still shows running the same command line. */
function stillRunning(rows: readonly ProcessRow[], known: readonly ProcessRow[]): readonly ProcessRow[] {
  return known.filter((entry) => rows.some((row) => row.pid === entry.pid && row.args === entry.args));
}

/**
 * The agent processes the run's recorder started: rows of the agent's program whose parent's command line holds
 * `recorderWord`. Any other process of the agent's program is one the agent started for itself, such as a server
 * other sessions share, and never the run's to end.
 */
function runAgentsOf(
  rows: readonly ProcessRow[],
  input: { readonly recorderWord: string; isAgent(row: ProcessRow): boolean },
): readonly ProcessRow[] {
  return rows.filter(
    (row) =>
      rows.some((parent) => parent.pid === row.ppid && parent.args.includes(input.recorderWord)) &&
      input.isAgent(row),
  );
}

export type { ProcessRow };
export { descendantsOf, processRowsOf, runAgentsOf, stillRunning, treeOf };
