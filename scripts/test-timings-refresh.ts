// Rewrites scripts/test-timings.json from a CI run's log, read on standard input:
//
//   gh run view <run id> --log | bun run test-timings
//
// Several logs may be joined. Use runs of `main` whose every shard passed on both platforms: a log that lacks a shard
// lacks that shard's files, and Bun would spread them as files it has no time for.

import { timingsFrom } from "./test-timings.ts";

const TIMINGS_FILE = new URL("test-timings.json", import.meta.url);

const { shards, timings } = timingsFrom(await Bun.stdin.text());
if (shards === 0) {
  console.error("no shard's file times in the log read: scripts/test-timings.json is left as it is");
  process.exitCode = 1;
} else {
  await Bun.write(TIMINGS_FILE, `${JSON.stringify(timings, null, 2)}\n`);
  console.log(`${Object.keys(timings.files).length} files from ${shards} shard reports`);
}
