import type { ScopeLaunch, ScopeLimits, SeatScopes } from "#features/seats/seat-scopes.port.ts";
import type { IdSource, TokenBytes } from "#kernel/id-source.port.ts";
import type { LogFields, Logger } from "#kernel/logger.port.ts";
import { parseScopeName, type ScopeName, type ScopeRoot } from "#kernel/scope-name.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { rootTagOf } from "./seat-scope-units.ts";
import { createSystemdScopeAdapter, type SystemdScopesDeps } from "./seat-scopes.adapter.ts";

const RUN_ID_LENGTH = 8;
const HEX_RADIX = 16;
const HEX_DIGITS_PER_BYTE = 2;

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

/** The properties a seat's scope is started with, in order, as the legacy had them. */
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
    "--slice=app-seatd.slice",
    "--",
  ];
}

const ids: IdSource = {
  uuid: () => crypto.randomUUID(),
  token: (bytes: TokenBytes) =>
    Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
      byte.toString(HEX_RADIX).padStart(HEX_DIGITS_PER_BYTE, "0"),
    ).join(""),
};

interface LoggedLine {
  readonly level: "info" | "warn" | "error";
  readonly message: string;
  readonly fields: LogFields | undefined;
}

function lineRecorder(lines: LoggedLine[], level: LoggedLine["level"]): Logger["info"] {
  return (message: string, fields?: LogFields): void => {
    lines.push({ level, message, fields });
  };
}

function recordingLogger(): { readonly logger: Logger; readonly lines: LoggedLine[] } {
  const lines: LoggedLine[] = [];
  return {
    lines,
    logger: {
      info: lineRecorder(lines, "info"),
      warn: lineRecorder(lines, "warn"),
      error: lineRecorder(lines, "error"),
    },
  };
}

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat name refused: ${raw}`);
  }
  return parsed.value;
}

/** A unit name that a seat scope can carry, or an error naming the one that cannot. */
function scopeNamed(raw: string): ScopeName {
  const parsed = parseScopeName(raw);
  if (!parsed.ok) {
    throw new Error(`test scope name refused: ${raw}`);
  }
  return parsed.value;
}

function newScopes(overrides: Partial<SystemdScopesDeps> = {}): {
  readonly scopes: SeatScopes;
  readonly lines: LoggedLine[];
} {
  const { logger, lines } = recordingLogger();
  return {
    scopes: createSystemdScopeAdapter({
      ids,
      logger,
      isUncappedAllowed: false,
      userBus: USER_BUS,
      root: TEST_ROOT,
      ...overrides,
    }),
    lines,
  };
}

function prepared(scopes: SeatScopes, seat: SeatName): ScopeLaunch {
  const launch = scopes.prepare(seat, LIMITS);
  if (launch === undefined) {
    throw new Error("this host has no systemd-run, so the scope tests cannot run");
  }
  return launch;
}

export type { LoggedLine };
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
  scopeNamed,
  seatNamed,
  TEST_ROOT,
  USER_BUS,
};
