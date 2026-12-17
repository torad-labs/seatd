// The durations in scripts/test-timings.json, by which Bun cuts CI's shards and starts the slowest files first, made
// from what CI itself measured. Each shard prints its files' times on one line (timingsLine), and a run's log, or
// several runs', is read back into the file (timingsFrom, by test-timings-refresh.ts). A file keeps the longest time
// any shard of any platform reported, so the shards balance on the slower platform, which is the one a run waits for.

import type { FileTime } from "./test-file-times.ts";

/** What marks a shard's line in a log, after whatever the log's own columns put before it. */
const MARK = "file-times-ms: ";
const LINE = new RegExp(`${MARK}(?<json>\\{.*\\})\\s*$`, "gmu");
/** Below this a file moves no shard: it is left out, and Bun spreads the files it has no time for evenly. */
const FLOOR_MS = 1000;
const MS_IN_SECOND = 1000;

/** The file Bun reads: each file's duration in milliseconds, the slowest first. */
export interface Timings {
  readonly version: 1;
  readonly files: Readonly<Record<string, number>>;
}

/** One shard's files that took a second or more, as the line a log keeps. */
export function timingsLine(times: readonly FileTime[]): string {
  const files: Record<string, number> = {};
  for (const { file, seconds } of times) {
    const ms = Math.round(seconds * MS_IN_SECOND);
    if (ms >= FLOOR_MS) {
      files[file] = ms;
    }
  }
  return `${MARK}${JSON.stringify(files)}`;
}

/** How many shard lines a log holds, and the timings they make: each file's longest time, the slowest first. */
export function timingsFrom(log: string): { readonly shards: number; readonly timings: Timings } {
  const longest = new Map<string, number>();
  let shards = 0;
  for (const match of log.matchAll(LINE)) {
    shards += 1;
    const files: Record<string, number> = JSON.parse(match.groups?.json ?? "{}");
    for (const [file, ms] of Object.entries(files)) {
      longest.set(file, Math.max(ms, longest.get(file) ?? 0));
    }
  }
  const slowestFirst = [...longest].toSorted(([a, aMs], [b, bMs]) => bMs - aMs || a.localeCompare(b));
  return { shards, timings: { version: 1, files: Object.fromEntries(slowestFirst) } };
}
