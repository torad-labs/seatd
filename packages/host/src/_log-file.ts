function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The JSON object `text` is; it throws for any other JSON value. */
export function parseObject(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new Error(`not a JSON object: ${text}`);
  }
  return parsed;
}

/** Runs with a log file of the test's own, since tests in one file run concurrently, and removes it after. */
export async function withLogFile(run: (file: Bun.BunFile) => Promise<void>): Promise<void> {
  const file = Bun.file(`/tmp/seatd-log-file-${crypto.randomUUID()}.log`);
  try {
    await run(file);
  } finally {
    if (await file.exists()) {
      await file.delete();
    }
  }
}

/** Every line written, each parsed as the JSON object the logger writes. */
export async function linesOf(file: Bun.BunFile): Promise<readonly Record<string, unknown>[]> {
  return (await file.text())
    .split("\n")
    .filter((line) => line.length > 0)
    .map(parseObject);
}
