import { err, ok, type Result } from "@seatd/protocol/protocol-result";

/*
 * A size of memory on the command line (`14G`, `512M`, `1.5G`, or plain bytes), in units of 1024, as `groupSet` takes
 * a cap and `seatUsage` prints one.
 */

const SIZE_PATTERN = /^(?<amount>\d+(?:\.\d+)?)(?<unit>[KMGT])?$/u;
/** The units in order, each 1024 of the one before it, after bytes, which are written with no unit. */
const UNITS = ["", "K", "M", "G", "T"];
const PER_UNIT = 1024;

/** The size in whole bytes. A unit not written means bytes. */
export function parseSizeBytes(raw: string, flagName: string): Result<number, string> {
  const match = SIZE_PATTERN.exec(raw);
  if (match === null) {
    return err(`${flagName} must be a size such as 14G, 1.5G or 512M, in units of 1024`);
  }
  const unitBytes = PER_UNIT ** UNITS.indexOf(match.groups?.unit ?? "");
  const bytes = Math.floor(Number(match.groups?.amount) * unitBytes);
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    return err(`${flagName} is not a size this machine could have: ${raw}`);
  }
  return ok(bytes);
}
