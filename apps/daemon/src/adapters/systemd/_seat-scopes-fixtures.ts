import { createCryptoIdSource } from "@seatd/host/crypto-id-source.adapter";
import { createMemoryLogger, type MemoryLogLine } from "@seatd/host/logger.memory";
import type { ScopeLaunch, ScopeLimits, SeatScopes } from "#features/seats/seat-scopes.port.ts";
import type { ScopeName, ScopeRoot } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { rootTagOf } from "./seat-scope-units.ts";
import { createSystemdScopeAdapter, type SystemdScopesDeps } from "./seat-scopes.adapter.ts";

const RUN_ID_LENGTH = 8;

/** Every scope these tests start is named for this run, so what a failed run leaves is findable. */
const RUN = crypto.randomUUID().slice(0, RUN_ID_LENGTH);

/** How many arguments `choom -n <adjustment> --` adds after the scope's `--`, and how many of them follow `choom`. */
const CHOOM_ARGUMENT_COUNT = 4;
const CHOOM_OPTION_COUNT = 3;

const LIMITS: ScopeLimits = { memoryHigh: "256M", memoryMax: "512M", memorySwapMax: "0" };

/** A daemon that can reach the user's systemd, as one started from its user unit can. */
const USER_BUS: SystemdScopesDeps["userBus"] = {
  xdgRuntimeDir: "/run/user/1000",
  dbusSessionBusAddress: undefined,
};
/** A daemon started with neither variable and no runtime folder of its user's to fall back on. */
const NO_USER_BUS: SystemdScopesDeps["userBus"] = {
  xdgRuntimeDir: undefined,
  dbusSessionBusAddress: undefined,
};

/** The root these tests' scopes name: the default one, so a scope that names no root counts as it does there. */
const TEST_ROOT: ScopeRoot = { tag: rootTagOf("/tmp/seatd-scope-tests"), isDefault: true };

/** The name of the property that caps a scope's swap, which the secret scan reads as a key. */
const SWAP_MAX_PROPERTY = "MemorySwapMax";

/** The properties a seat's scope is started with, in order. */
const SCOPE_PROPERTIES: readonly (readonly [name: string, value: string])[] = [
  ["KillSignal", "SIGHUP"],
  ["TimeoutStopSec", "8"],
  ["MemoryHigh", "256M"],
  ["MemoryMax", "512M"],
  [SWAP_MAX_PROPERTY, "0"],
  ["TasksMax", "4096"],
  ["CPUQuota", "800%"],
];

/** What follows `systemd-run` in a seat's command line: the scope, its properties, and the `--` before the program. */
function scopeArguments(scope: ScopeName): string[] {
  return [
    "--user",
    "--scope",
    "--expand-environment=no",
    "--collect",
    "-p",
    "Delegate=yes",
    `--unit=${scope}`,
    ...SCOPE_PROPERTIES.flatMap(([name, value]) => ["-p", `${name}=${value}`]),
    "--",
  ];
}

function newScopes(overrides: Partial<SystemdScopesDeps> = {}): {
  readonly scopes: SeatScopes;
  readonly lines: readonly MemoryLogLine[];
} {
  const logger = createMemoryLogger();
  return {
    scopes: createSystemdScopeAdapter({
      ids: createCryptoIdSource(),
      logger,
      isUncappedAllowed: false,
      userBus: USER_BUS,
      root: TEST_ROOT,
      ...overrides,
    }),
    lines: logger.lines(),
  };
}

function prepared(scopes: SeatScopes, seat: SeatName): ScopeLaunch {
  const launch = scopes.prepare(seat, LIMITS);
  if (launch === undefined) {
    throw new Error("this host has no systemd-run, so the scope tests cannot run");
  }
  return launch;
}

export {
  CHOOM_ARGUMENT_COUNT,
  CHOOM_OPTION_COUNT,
  LIMITS,
  NO_USER_BUS,
  newScopes,
  prepared,
  RUN,
  SWAP_MAX_PROPERTY,
  scopeArguments,
  TEST_ROOT,
  USER_BUS,
};
