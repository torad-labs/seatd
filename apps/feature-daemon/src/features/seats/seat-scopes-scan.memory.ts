import type { ScopeName } from "#kernel/scope-name.ts";
import type { SurvivorScan } from "./seat-scopes.port.ts";

/*
 * The survivor scan of the memory scopes (`seat-scopes.memory.ts`): every running scope as it is asked, unless a test
 * made the next scans fail or held one.
 */

/** What the scan reads of the memory scopes: the running scopes, and how often it was asked. */
interface ScannedTable {
  readonly running: ReadonlyMap<string, { readonly scope: ScopeName }>;
  readonly asked: { scans: number };
}

/** What the next calls are to fail with. */
interface Failures {
  stops: number;
  scans: number;
  prepare: string | undefined;
  /** What the next scan waits on before it answers, if it is held. */
  heldScan: Promise<void> | undefined;
}

/** What a survivor scan finds as it is asked: unknown while scans are set to fail, else every running scope. */
function scanNow(table: ScannedTable, failures: Failures): SurvivorScan {
  if (failures.scans > 0) {
    failures.scans -= 1;
    return { kind: "unknown" };
  }
  return { kind: "known", scopes: [...table.running.values()].map((held) => held.scope) };
}

/** A survivor scan: what is running as it is asked, answered at once unless the scan was held. */
function listSurvivors(table: ScannedTable, failures: Failures): Promise<SurvivorScan> {
  table.asked.scans += 1;
  const scan = scanNow(table, failures);
  const { heldScan } = failures;
  failures.heldScan = undefined;
  if (heldScan === undefined) {
    return Promise.resolve(scan);
  }
  return heldScan.then(() => scan);
}

export type { Failures };
export { listSurvivors };
