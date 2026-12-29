import { platformLease } from "./_platform-lease.ts";
import { JournalRetention } from "./pipe-journal-retention.adapter.ts";

/* One launcher's sweep, in a process of its own: it says it is ready, and sweeps once its input ends. */

const [directory = "", budget = ""] = process.argv.slice(2);
const lease = platformLease();

process.stdout.write("ready\n");
await Bun.stdin.text();
await new JournalRetention({ directory, folder: "sources", lease, budget, now: () => Date.now() }).sweep();
