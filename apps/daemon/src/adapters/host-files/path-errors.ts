import { hasErrorCode } from "@seatd/protocol/thrown-error";

/** What the system says of a path that is not there, may not be looked at, or went with the process it named. */
const PATH_ERROR_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "EISDIR",
  "EACCES",
  "EPERM",
  "ELOOP",
  "ENXIO",
  "ENAMETOOLONG",
  "ESRCH",
]);

/** Whether a look at a path failed for what the path is, which answers the look, and not for a fault to throw on. */
export function isExpectedPathError(error: unknown): boolean {
  return hasErrorCode(error, PATH_ERROR_CODES);
}
