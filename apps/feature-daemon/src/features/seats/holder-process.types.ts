/*
 * The terminal holder's own process, as the held terminals name it and read it (20-terminal-holder.md section 6.4,
 * `holder-presence.service.ts`).
 */

/** One life of the holder's pid: the pid, and its start exactly as the host wrote it when the holder answered. */
interface HolderLife {
  readonly pid: number;
  readonly start: string;
}

/**
 * The holder's process as this daemon named it when the holder answered (`holder-presence.service.ts`): the life the
 * daemon read for the pid the welcome gave, that pid alone when its life could not be read, or a welcome whose pid
 * cannot name a process at all.
 */
type HolderProcess =
  | { readonly kind: "life"; readonly life: HolderLife }
  | { readonly kind: "pidOnly"; readonly pid: number }
  | { readonly kind: "brokenWelcome"; readonly pid: number };

/**
 * What the host says of that process now. `anotherLife`: a process has its pid under a start other than the one read
 * when the holder answered, which seats treat as unknown.
 */
type HolderReading = "alive" | "gone" | "unknown" | "anotherLife";

export type { HolderProcess, HolderReading };
