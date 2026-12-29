/*
 * Processes as they start and end, told by the operating system rather than found by looking. A look at the tree misses
 * whatever starts and ends between two looks (process-tree.ts), and what an agent runs is mostly that short.
 */

type ProcessEvent = {
  /** When it was heard, in ms since the epoch, where whoever passed it on says. */
  readonly at?: number;
} /**
 * `command` and `workDir` are null when it had ended, or changed, before they could be read. `workDir` alone is null
 * when its path is longer than the host can say, and when this user may not read it, as of a program run with more
 * rights than its caller's (`sudo`, `ping`). So null says nothing of where the process works.
 */ & (
  | {
      readonly kind: "started";
      readonly pid: number;
      readonly parent: number;
      readonly command: string | null;
      readonly workDir: string | null;
    }
  /** The process became another program. */
  | {
      readonly kind: "replaced";
      readonly pid: number;
      readonly command: string | null;
      readonly workDir: string | null;
    }
  /** Its exit code or the number of the signal that ended it; both null where the host does not say. */
  | {
      readonly kind: "exited";
      readonly pid: number;
      readonly code: number | null;
      readonly signal: number | null;
    }
);

/** What `follow` began. */
interface Following {
  /** Whether all that already ran below the root could be read, so that a process not told of was not there. */
  readonly isWhole: boolean;
  stop(): void;
}

interface ProcessEvents {
  /**
   * `complete`: the host tells of every process, however short. `partial`: one that ends before it is looked for may
   * be missed.
   */
  readonly coverage: "complete" | "partial";
  /**
   * Tells `hear` of every process that descends from `root` from now on, and first of those that already do. Of `root`
   * itself it tells when it is replaced and when it ends, never that it started.
   */
  follow(root: number, hear: (event: ProcessEvent) => void): Following;
  /** The caller waits for what has happened by now. Only a source that gathers events before it passes them on has it. */
  hurry?(): void;
  close(): void;
}

export type { Following, ProcessEvent, ProcessEvents };
