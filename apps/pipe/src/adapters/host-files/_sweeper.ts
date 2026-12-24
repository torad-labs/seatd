import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { createFlockPathLease } from "@seatd/host/darwin/flock-path-lease.adapter";
import { createAbstractPathLease } from "@seatd/host/linux/abstract-path-lease.adapter";
import type { PathLease } from "@seatd/host/path-lease.port";
import { JournalRetention } from "./pipe-journal-retention.adapter.ts";

/* One launcher's sweep, in a process of its own: it says it is ready, and sweeps once its input ends. */

const [directory = "", budget = ""] = process.argv.slice(2);
const lease = ofThisPlatform({
  darwin: createFlockPathLease,
  linux: (): PathLease => createAbstractPathLease({ prefix: "sweep-test-" }),
})();

process.stdout.write("ready\n");
await Bun.stdin.text();
await new JournalRetention({ directory, folder: "sources", lease, budget, now: () => Date.now() }).sweep();
