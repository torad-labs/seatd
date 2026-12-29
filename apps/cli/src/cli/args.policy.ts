const FLAG_SAFE = "--safe";
const ALLOWED_FLAGS: ReadonlySet<string> = new Set(["--raw", FLAG_SAFE, "--unsafe-raw"]);

export interface AttachInvocation {
  readonly seat: string;
  readonly isSafeRender: boolean;
}

/** `seatd-attach`'s own words read: one seat and its flags, or nothing when they are not that. */
export function parseAttachInvocation(args: readonly string[]): AttachInvocation | undefined {
  const flags = args.filter((word) => ALLOWED_FLAGS.has(word));
  if (new Set(flags).size !== flags.length) {
    return undefined;
  }
  const seatCandidates = args.filter((word) => !ALLOWED_FLAGS.has(word));
  if (seatCandidates.length !== 1) {
    return undefined;
  }
  const [seat] = seatCandidates;
  if (seat === undefined || seat.length === 0 || seat.startsWith("--")) {
    return undefined;
  }
  return {
    seat,
    isSafeRender: flags.includes(FLAG_SAFE),
  };
}
