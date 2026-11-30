/** Pure error formatting and errno classification helpers for the ACP bridge. */

const EXPECTED_FS_CODES = new Set(["ENOENT", "ENOTDIR", "EISDIR", "EACCES", "EPERM", "ELOOP"]);

export function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export function errorCode(error: unknown): string | undefined {
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

export function isExpectedFsError(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && EXPECTED_FS_CODES.has(code);
}

export function ignoreExpectedFsError(
  log: (line: string) => void,
  message: string,
): (error: unknown) => undefined {
  return (error: unknown): undefined => {
    if (!isExpectedFsError(error)) {
      log(`${message}: ${describeError(error)}`);
    }
  };
}

/** Classifies a `process.kill(pid, 0)` error: `ESRCH` means gone, `EPERM` means alive, anything else rethrows. */
export function isPidAliveOnError(error: unknown): boolean {
  const code = errorCode(error);
  if (code === "ESRCH") {
    return false;
  }
  if (code === "EPERM") {
    return true;
  }
  throw error;
}
