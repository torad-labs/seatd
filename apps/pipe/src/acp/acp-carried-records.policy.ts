/*
 * The pid space and the boot a launch's pid and start are of, as text. Nothing here does I/O.
 */

/**
 * Where the folder's launches were recorded: the pid space and the boot their pids and starts are of. Both are kept as
 * they were read: whether a boot's identity is one a platform writes is asked where two are compared (`bootIdOf`).
 */
interface FolderOrigin {
  readonly pidDomain: string | undefined;
  readonly bootId: string | undefined;
}

/** A boot's identity as a platform writes one: a UUID, from Linux's `boot_id` or macOS's `kern.bootsessionuuid`. */
const BOOT_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu;
/**
 * Linux makes its own at random at each boot and writes it in lower case: a UUID of version 4 and the usual variant,
 * and no other is one its kernel made.
 */
const LINUX_BOOT_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
/**
 * A Linux machine's pid space, named after the machine's own id as the system writes one:
 * `linux:<machine-id>:<pid namespace>` (`@seatd/host`, `linux/host-facts.adapter.ts`). A Mac's is the constant
 * `darwin`, the same on every Mac, and names no machine.
 */
const MACHINE_PID_DOMAIN = /^linux:(?<machine>[a-f0-9]{32}):pid:\[[1-9]\d*\]$/u;
const PLACEHOLDER = /^(?:0+|f+)$/iu;

/**
 * Whether an identity a platform writes in hex is one it never made: every bit clear, which stands for an identity
 * not yet set, or every bit set. Neither names a boot or a machine, so neither is one that differs from another or
 * is the same as another: nothing is concluded from it. This is the one test of it, for every identity the proofs
 * of a boot and of a machine are made from (`bootIdOf`, `isMachinePidDomain`).
 */
function isPlaceholderId(hex: string): boolean {
  return PLACEHOLDER.test(hex.replaceAll("-", ""));
}

/**
 * The boot a record or a host names; nothing for text that is no boot's identity: given empty, blank, cut short, in
 * any other words, or as a placeholder no boot has. Such text is not a boot that differs from another. It says
 * nothing of which boot it was, on a record's side and on the host's own alike, so nothing is concluded from it.
 */
function bootIdOf(text: string | undefined): string | undefined {
  if (text === undefined || !BOOT_ID.test(text) || isPlaceholderId(text)) {
    return undefined;
  }
  return text;
}

/** Whether a boot's identity is one Linux's kernel made, the only platform a reboot is proven on (`originScopeOf`). */
function isLinuxBootId(bootId: string): boolean {
  return LINUX_BOOT_ID.test(bootId);
}

/**
 * Whether a pid space is named after its machine, so that an earlier boot in it is that machine's own
 * (`originScopeOf`): Linux's, in full, with a machine id a system set and a pid namespace of some number. One named
 * after a placeholder is named after no machine: every machine whose id was never set has that name.
 */
function isMachinePidDomain(pidDomain: string): boolean {
  const machine = MACHINE_PID_DOMAIN.exec(pidDomain)?.groups?.machine;
  return machine !== undefined && !isPlaceholderId(machine);
}

export type { FolderOrigin };
export { bootIdOf, isLinuxBootId, isMachinePidDomain };
