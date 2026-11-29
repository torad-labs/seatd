import type { ProcessFacts } from "./process-facts.port.ts";

/*
 * The world the ProcessFacts suite (process-facts.contract.ts) looks at: real children on a real host, or scripted
 * ones in the memory table, started and ended without the suite knowing how they were made.
 */

/** A file a child holds open, as the host's own stat of it names it. */
export interface WorldFile {
  readonly device: bigint;
  readonly inode: bigint;
}

/** A child the world started, until the world ends it. */
export interface WorldChild {
  readonly pid: number;
  /** The pid that started it, as the host should report its parent. */
  readonly parent: number;
  /** For a child on a terminal, that terminal's device number as its own standard input reports it. */
  readonly terminal: number | undefined;
  /** For a child with open files, the one it writes and the one it reads. */
  readonly files?: { readonly writing: WorldFile; readonly reading: WorldFile } | undefined;
  /** For a child with a variable, the one it was started with. */
  readonly variable?: { readonly name: string; readonly value: string } | undefined;
  signal(name: "SIGSTOP" | "SIGCONT"): void;
  /** Ends it and waits until it is reaped. */
  end(): Promise<void>;
}

/** What kind of child a world starts. */
export type WorldChildKind =
  | "sleeping"
  | "busy"
  | "holding"
  | "on-terminal"
  | "with-open-files"
  | "with-variable";

export interface ProcessWorld {
  readonly facts: ProcessFacts;
  /** Starts a child of this kind and answers once it is in that state. */
  child(kind: WorldChildKind): Promise<WorldChild>;
  /** Lets this much of the world's time pass: real time in a real world. */
  pass(ms: number): Promise<void>;
  /** A pid no live process has. */
  absentPid(): number;
}
