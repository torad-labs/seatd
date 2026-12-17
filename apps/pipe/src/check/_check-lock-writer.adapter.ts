import { putFileOnceSync } from "../adapters/host-files/check-files.adapter.ts";

/*
 * A writer of a check's lock, for check-lock.adapter.integration.test.ts: it puts the lock at the path it is given
 * as a run does (`putFileOnceSync`, its temporary named for this process's pid and a token), with text long enough
 * that the test can kill it outright part way through, as a crash would. It says on its error stream that it is ready,
 * and writes once its input ends.
 */

const [path = "", size = "0"]: readonly string[] = Bun.argv.slice(2);

const text = "0".repeat(Number(size));
// Started and ready: the test looks for its lock only from here, however long starting took.
await Bun.write(Bun.stderr, "ready\n");
await Bun.stdin.text();
putFileOnceSync(path, { text, writer: `${String(process.pid)}.dead-run` });
