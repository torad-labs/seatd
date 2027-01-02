// Rewrites scripts/test-timings.json from a CI run's log, read on standard input:
//
//   gh run view <run id> --log | bun run test-timings
//
// Several logs may be joined. Use pushes to main whose every shard passed on both platforms: a log that lacks a shard
// lacks that shard's files, a pull request's may lack the command-ownership tests (ci-ownership-tests.ts), and Bun
// would weigh them as files it has no time for. The files that had a time and have none in the log read are counted,
// so a missing shard shows.

import { type Timings, timingsFrom } from "./test-timings.ts";

const TIMINGS_FILE = new URL("test-timings.json", import.meta.url);

const { lines, timings } = timingsFrom(await Bun.stdin.text());
if (lines === 0) {
  console.error("no file times in the log read: scripts/test-timings.json is left as it is");
  process.exitCode = 1;
} else {
  const before: Timings = await Bun.file(TIMINGS_FILE).json();
  const gone = Object.keys(before.files).filter((file) => !(file in timings.files));
  await Bun.write(TIMINGS_FILE, `${JSON.stringify(timings, null, 2)}\n`);
  console.log(`${Object.keys(timings.files).length} files from ${lines} lines of file times`);
  if (gone.length > 0) {
    console.warn(
      `${gone.length} files had a time and have none now, ${gone[0]} among them: deleted, or a shard missing`,
    );
  }
}
