const FLAG_RAW = "--raw";
const FLAG_SAFE = "--safe";
const FLAG_UNSAFE_RAW = "--unsafe-raw";

export interface AttachInvocation {
  readonly seat: string;
  readonly isRawTransport: boolean;
  readonly isSafeRender: boolean;
}

export function parseAttachInvocation(argv: readonly string[]): AttachInvocation | undefined {
  const operands = argv.slice(2);
  const allowedFlags = new Set([FLAG_RAW, FLAG_SAFE, FLAG_UNSAFE_RAW]);
  const flagCounts = new Map<string, number>();
  for (const operand of operands) {
    if (allowedFlags.has(operand)) {
      flagCounts.set(operand, (flagCounts.get(operand) ?? 0) + 1);
    }
  }
  for (const count of flagCounts.values()) {
    if (count > 1) {
      return undefined;
    }
  }
  const flagOperands = operands.filter((operand) => allowedFlags.has(operand));
  const seatCandidates = operands.filter((operand) => !allowedFlags.has(operand));
  if (seatCandidates.length !== 1) {
    return undefined;
  }
  const [seat] = seatCandidates;
  if (seat === undefined || seat.length === 0 || seat.startsWith("--")) {
    return undefined;
  }
  return {
    seat,
    isRawTransport: true,
    isSafeRender: flagOperands.includes(FLAG_SAFE),
  };
}
