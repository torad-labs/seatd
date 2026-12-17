import { putFileOnceSync } from "../adapters/host-files/check-files.adapter.ts";

/*
 * A writer of a check's lock, for check-lock.adapter.integration.test.ts: it puts the lock at the path it is given
 * as a run does (`putFileOnceSync`, its temporary named for this process's pid and a token), with text long enough
 * that the test can kill it outright part way through, as a crash would.
 */

const [path = "", size = "0"]: readonly string[] = Bun.argv.slice(2);

putFileOnceSync(path, { text: "0".repeat(Number(size)), writer: `${String(process.pid)}.dead-run` });
