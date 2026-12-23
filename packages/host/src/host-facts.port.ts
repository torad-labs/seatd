/*
 * The few facts the daemon reads about the machine it runs on (.dev/plans/macos-support, milestone 05), one contract
 * for every platform; its suite is host-facts.contract.ts. Each read answers undefined where the host does not say.
 */

export interface HostFacts {
  /** The machine's memory, in bytes. */
  memoryBytes(): number | undefined;
  /**
   * How much of it programs can still be given without swapping, in bytes, as the kernel itself estimates it: the
   * cache it would drop counts, so this is more than the free memory. Undefined where the kernel has no such figure,
   * never a figure worked out from others.
   */
  availableMemoryBytes(): number | undefined;
  /** The identity of this boot: the same across a daemon's restarts, and new at every boot of the machine. */
  bootId(): string | undefined;
  /** The name of the pid space this process lives in, in the form harnesses write in their own records. */
  pidDomain(): string | undefined;
}
