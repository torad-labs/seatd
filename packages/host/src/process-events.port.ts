/*
 * Processes as they start and end, told by the operating system rather than found by looking. A look at the tree misses
 * whatever starts and ends between two looks (process-tree.ts), and what an agent runs is mostly that short.
 */

type ProcessEvent =
  /** `command` and `workDir` are null when it had ended, or changed, before they could be read. */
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
    };

interface ProcessEvents {
  /**
   * `complete`: the host tells of every process, however short. `partial`: one that ends before it is looked for may
   * be missed.
   */
  readonly coverage: "complete" | "partial";
  /**
   * Tells `hear` of every process that descends from `root` from now on, and first of those that already do. `root`
   * itself is not told of. The function it returns stops that.
   */
  follow(root: number, hear: (event: ProcessEvent) => void): () => void;
  close(): void;
}

export type { ProcessEvent, ProcessEvents };
