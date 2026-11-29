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

async function statOf(path: string | undefined): Promise<TranscriptStat | undefined> {
  if (path === undefined) {
    return undefined;
  }
  const stat = await Bun.file(path)
    .stat()
    .catch(() => undefined);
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
  const bytes = await Bun.file(path)
    .slice(from, to)
    .bytes()
    .catch(() => undefined);
  if (bytes === undefined) {
    return undefined;
  }
  return { from, bytes };
}

async function textOf(path: string | undefined): Promise<string | undefined> {
  if (path === undefined || (await statOf(path)) === undefined) {
    return undefined;
  }
  return Bun.file(path)
    .text()
    .catch(() => undefined);
}

async function entriesOf(dir: string | undefined, pattern: string): Promise<readonly string[]> {
  if (dir === undefined) {
    return [];
  }
  try {
    return await Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: dir, onlyFiles: false }));
  } catch {
    return [];
  }
}

export type { TranscriptRange, TranscriptSlice, TranscriptStat };
export { entriesOf, sliceOf, statOf, textOf };
