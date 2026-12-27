import type { SeatLimits } from "#features/seats/seat-service-deps.port.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { CapCeilings } from "#kernel/seat-caps.ts";
import { groupCapCeilingsOf, seatCapCeilingsOf } from "./cap-ceilings.ts";
import type { DaemonConfig } from "./daemon-config.ts";

/** The seats a test root holds unless its test asks for another count. */
const DEFAULT_MAX_SEATS = 8;
/** The caps every seat's scope runs under in a test root, which are also the most a spawn may ask of its own. */
const TEST_ROOT_SCOPE_LIMITS = { memoryHigh: "4G", memoryMax: "6G", memorySwapMax: "1G" };

/** Longer than any test turns its clock, so a scan a test holds is waited for until the test lets it go. */
const TEST_ROOT_SCAN_WAIT_MS = 3_600_000;

/** The seat limits a test root runs with: short scope stops, and its seats working in its root. */
function testRootSeatLimits(maxSeats: number | undefined, rootDir: AbsolutePath): SeatLimits {
  return {
    maxSeats: maxSeats ?? DEFAULT_MAX_SEATS,
    scopeStops: { attemptLimit: 2, retryDelayMs: 10 },
    scopeLimits: TEST_ROOT_SCOPE_LIMITS,
    capCeilings: seatCapCeilingsOf({}, { scopeLimits: TEST_ROOT_SCOPE_LIMITS, hostMemoryBytes: undefined }),
    survivorScanTimeoutMs: TEST_ROOT_SCAN_WAIT_MS,
    checkpointIntervalMs: 30_000,
    defaultWorkDir: rootDir,
  };
}

/** A test root's group ceilings: the daemon's defaults, no bound on a limit and systemd's default for a weight. */
function testRootGroupCapCeilings(): CapCeilings {
  return groupCapCeilingsOf({}, { hostMemoryBytes: undefined });
}

/** How a test root reaches the user's systemd: it gives its commands and seats nothing of its own. */
const TEST_ROOT_REACH: Pick<DaemonConfig, "systemdCommandEnv" | "userBus"> = {
  systemdCommandEnv: undefined,
  userBus: { xdgRuntimeDir: undefined, dbusSessionBusAddress: undefined },
};

export { TEST_ROOT_REACH, testRootGroupCapCeilings, testRootSeatLimits };
