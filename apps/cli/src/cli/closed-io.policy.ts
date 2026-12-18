/*
 * The one place that says which failures of a write to the terminal, or to a stream standing for it, mean it is gone:
 * the person closed the window, the pipe ended, the socket closed. `attach`, the Watch, `top` and the spinner each
 * put the terminal back, or stop drawing, without a word about a terminal that is no longer there.
 */

const CLOSED_IO_CODES: ReadonlySet<string> = new Set([
  "EBADF",
  "ENOTTY",
  "EIO",
  "EPIPE",
  "ENXIO",
  "ENODEV",
  "ECONNRESET",
  "ERR_STREAM_DESTROYED",
  "ERR_SOCKET_CLOSED",
]);
const CLOSED_IO_PREFIX =
  /^(?:EPIPE|EIO|EBADF|ENOTTY|ENXIO|ENODEV|ECONNRESET|ERR_STREAM_DESTROYED|ERR_SOCKET_CLOSED)\b/u;

/** True when `error` is a closed or unavailable terminal/socket I/O failure. */
function isClosedIoError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return CLOSED_IO_CODES.has(error.code);
  }
  return error instanceof Error && CLOSED_IO_PREFIX.test(error.message);
}

export { isClosedIoError };
