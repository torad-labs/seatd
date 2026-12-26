// The durations in scripts/test-timings.json, by which Bun cuts CI's shards and starts the slowest files first, made
// from what CI itself measured. Each shard prints its files' times (timingsLines), and a run's log, or several runs',
// is read back into the file (timingsFrom, by test-timings-refresh.ts). A file keeps the longest time any shard of any
// platform reported, so the shards balance on the slower platform, which is the one a run waits for.
//
// Every file is listed, the quickest too. Bun weighs a file it has no time for as a middling one among those it has:
// with only the slow files listed, each of the many quick ones counted for seconds, and their number, not the load,
// decided the cut.

import type { FileTime } from "./test-file-times.ts";

/** What marks a line of file times in a log, after whatever the log's own columns put before it. */
const MARK = "file-times-ms: ";
const LINE = new RegExp(`${MARK}(?<json>\\{.*\\})\\s*$`, "gmu");
/** A shard's files go on several lines, so no line is long enough for a log to cut. */
const FILES_PER_LINE = 50;
const MS_IN_SECOND = 1000;

/** The file Bun reads: each file's duration in milliseconds, the slowest first. */
export interface Timings {
  readonly version: 1;
  readonly files: Readonly<Record<string, number>>;
}

/** One shard's files with what each took, as the lines a log keeps. A file too quick to measure counts for 1 ms. */
export function timingsLines(times: readonly FileTime[]): string[] {
  const lines: string[] = [];
  for (let start = 0; start < times.length; start += FILES_PER_LINE) {
    const files = times
      .slice(start, start + FILES_PER_LINE)
      .map(({ file, seconds }): [string, number] => [file, Math.max(1, Math.round(seconds * MS_IN_SECOND))]);
    lines.push(`${MARK}${JSON.stringify(Object.fromEntries(files))}`);
  }
  return lines;
}

/** How many lines of file times a log holds, and the timings they make: each file's longest time, the slowest first. */
export function timingsFrom(log: string): { readonly lines: number; readonly timings: Timings } {
  const longest = new Map<string, number>();
  let lines = 0;
  for (const match of log.matchAll(LINE)) {
    lines += 1;
    const files: Record<string, number> = JSON.parse(match.groups?.json ?? "{}");
    for (const [file, ms] of Object.entries(files)) {
      longest.set(file, Math.max(ms, longest.get(file) ?? 0));
    }
  }
  const slowestFirst = [...longest].toSorted(([a, aMs], [b, bMs]) => bMs - aMs || a.localeCompare(b));
  return { lines, timings: { version: 1, files: Object.fromEntries(slowestFirst) } };
}

/** Compare file-seconds, not elapsed time: two workers run files at once. */
export function describeHints(times: readonly FileTime[], hints: Timings): string {
  let measured = 0;
  let predicted = 0;
  let missing = 0;
  for (const { file, seconds } of times) {
    measured += seconds;
    const ms = hints.files[file];
    if (ms === undefined) {
      missing += seconds;
    } else {
      predicted += ms / MS_IN_SECOND;
    }
  }
  return (
    `file-seconds: ${measured.toFixed(1)} measured, ${predicted.toFixed(1)} hinted, ` +
    `${missing.toFixed(1)} measured without hints`
  );
}
