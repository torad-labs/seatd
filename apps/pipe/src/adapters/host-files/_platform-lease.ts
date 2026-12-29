import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { createFlockPathLease } from "@seatd/host/darwin/flock-path-lease.adapter";
import { createAbstractPathLease } from "@seatd/host/linux/abstract-path-lease.adapter";
import type { PathLease } from "@seatd/host/path-lease.port";

/** The leases of the host this runs on, held as a launcher holds them, and seen by every process of one test. */
const platformLease: () => PathLease = ofThisPlatform({
  darwin: createFlockPathLease,
  linux: (): PathLease => createAbstractPathLease({ prefix: "pipe-test-" }),
});

export { platformLease };
