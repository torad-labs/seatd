import { hasErrorCode, messageOf } from "@seatd/protocol/thrown-error";

/** Which file and pipe errors the bridge expects. */

const EXPECTED_FS_CODES = new Set(["ENOENT", "ENOTDIR", "EISDIR", "EACCES", "EPERM", "ELOOP"]);

const CLOSED_PIPE_CODES = new Set(["EPIPE", "ERR_STREAM_DESTROYED", "ECONNRESET", "EBADF"]);

export function isExpectedFsError(error: unknown): boolean {
  return hasErrorCode(error, EXPECTED_FS_CODES);
}

/** Whether a write failed because the other end of the pipe is closed. */
export function isClosedPipeError(error: unknown): boolean {
  return hasErrorCode(error, CLOSED_PIPE_CODES);
}

/** A read that finds nothing there answers nothing; any other failure is logged with `message` and answers nothing. */
export function ignoreExpectedFsError(
  log: (line: string) => void,
  message: string,
): (error: unknown) => undefined {
  return (error: unknown): undefined => {
    if (!isExpectedFsError(error)) {
      log(`${message}: ${messageOf(error)}`);
    }
  };
}
