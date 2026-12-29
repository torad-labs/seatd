import { isExpectedFsError } from "../../acp/acp-error.policy.ts";

type TranscriptRange =
  | { readonly head: number }
  | { readonly tail: number }
  | { readonly from: number; readonly to?: number };

interface TranscriptSlice {
  readonly from: number;
  readonly bytes: Uint8Array;
}

interface TranscriptStat {
  readonly size: number;
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
}

/** What `read` gives, or undefined when there is no file it may read. */
async function whenThere<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error: unknown) {
    if (isExpectedFsError(error)) {
      return undefined;
    }
    throw error;
  }
}

async function statOf(path: string | undefined): Promise<TranscriptStat | undefined> {
  if (path === undefined) {
    return undefined;
  }
  const stat = await whenThere(() => Bun.file(path).stat());
  if (stat?.isFile()) {
    const { size, dev, ino, mtimeMs } = stat;
    return { size, dev, ino, mtimeMs };
  }
  return undefined;
}

async function sliceOf(
  path: string | undefined,
  range: TranscriptRange,
): Promise<TranscriptSlice | undefined> {
  const stat = await statOf(path);
  if (path === undefined || stat === undefined) {
    return undefined;
  }
  let from = 0;
  let to = stat.size;
  if ("head" in range) {
    to = Math.min(to, range.head);
  } else if ("tail" in range) {
    from = Math.max(0, to - range.tail);
  } else {
    from = Math.min(range.from, to);
    to = Math.min(range.to ?? to, to);
  }
  const bytes = await whenThere(() => Bun.file(path).slice(from, to).bytes());
  if (bytes === undefined) {
    return undefined;
  }
  return { from, bytes };
}

async function textOf(path: string | undefined): Promise<string | undefined> {
  if (path === undefined || (await statOf(path)) === undefined) {
    return undefined;
  }
  return await whenThere(() => Bun.file(path).text());
}

async function entriesOf(dir: string | undefined, pattern: string): Promise<readonly string[]> {
  if (dir === undefined) {
    return [];
  }
  const names = await whenThere(() =>
    Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: dir, onlyFiles: false })),
  );
  return names ?? [];
}

async function dirMtimeOf(dir: string): Promise<number | undefined> {
  const stat = await whenThere(() => Bun.file(dir).stat());
  if (!stat?.isDirectory()) {
    return undefined;
  }
  return stat.mtimeMs;
}

/** Removes the file; false when there is none, or another process removed it first. */
async function isRemoved(path: string | undefined): Promise<boolean> {
  if (path === undefined) {
    return false;
  }
  try {
    await Bun.file(path).delete();
    return true;
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

export type { TranscriptRange, TranscriptSlice, TranscriptStat };
export { dirMtimeOf, entriesOf, isRemoved, sliceOf, statOf, textOf };
