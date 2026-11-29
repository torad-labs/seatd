import { describe, expect, test } from "bun:test";
import { base, CONTAINED, CONTAINMENT_VARIABLES, env } from "./_spawn-env-base.ts";
import { daemonKeyRows } from "./_spawn-env-daemon-rows.ts";
import { droppedKeyRows } from "./_spawn-env-rows.ts";
import { buildSpawnEnv, isSeatEnvKeyDelivered } from "./spawn-env.policy.ts";

/** Reads a JSON object of string values; `__proto__` stays an own key, as `JSON.parse` makes it. */
function parseEnv(json: string): Readonly<Record<string, string>> {
  const parsed: unknown = JSON.parse(json);
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("the environment must be a JSON object");
  }
  const pairs: [string, string][] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string") {
      throw new Error(`the variable ${key} is not a string`);
    }
    pairs.push([key, value]);
  }
  return Object.fromEntries(pairs);
}

/** Orders strings by UTF-16 code unit, as `sort()` does with no comparator. */
function byCodeUnits(left: string, right: string): -1 | 0 | 1 {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

describe("spawn environment policy", () => {
  for (const row of [...droppedKeyRows, ...daemonKeyRows]) {
    test(`${row.name}`, () => {
      expect(buildSpawnEnv(row.request)).toEqual(row.expected);
    });
  }

  test("a caller's __proto__ key stays a plain key and changes no prototype", () => {
    const callerEnv = parseEnv('{"__proto__": "x", "LANG": "C"}');
    const seatEnv = buildSpawnEnv({ ...base, callerEnv });
    expect(Object.getPrototypeOf(seatEnv)).toBe(Object.prototype);
    expect(Object.keys(seatEnv).sort(byCodeUnits)).toEqual([
      "LANG",
      "PATH",
      "SEATD_SEAT",
      "SEATD_SEAT_TOKEN",
      "TORAD_SEAT",
      "TORAD_SEAT_TOKEN",
      "__proto__",
    ]);
  });
});

const ENDPOINT_KEYS: readonly string[] = [
  "QUILL_BASE_URL",
  "OPENAI_BASE_URL",
  "HOME",
  "PATH",
  "TORAD_SEAT",
  "TORAD_SEAT_TOKEN",
  "TORAD_SEAT_MODEL",
  "SEATD_SEAT",
  "SEATD_SEAT_TOKEN",
  "SEATD_SEAT_MODEL",
  ...CONTAINMENT_VARIABLES,
  "LD_PRELOAD",
  "DYLD_INSERT_LIBRARIES",
  "NODE_OPTIONS",
  "BUN_OPTIONS",
  "BUN_BE_BUN",
  "NPM_CONFIG_REGISTRY",
  "BUN_INSTALL_CACHE_DIR",
  "PYTHONPATH",
  "BASH_FUNC_ls%%",
  "CORECLR_PROFILER_PATH_64",
  "TORAD_FLEET_ROOT",
  "SEATD_ROOT",
  "TORAD_SEATD_HARNESS_PROFILES",
  "TORAD_SEAT_MEMORY_MAX",
  "TORAD_ATTACH_TOKEN",
  "QUILL_BASE_URL=http",
  "",
];

/** What the delivery check is told: the containment's variables, with the default denylist. */
const DELIVERY: { readonly containmentVariables: readonly string[] } = {
  containmentVariables: CONTAINMENT_VARIABLES,
};

describe("a key a seat's start delivers as it was set", () => {
  test("is one whose value reaches a capped seat with a model unchanged, and only such a key", () => {
    const value = "http://127.0.0.1:8080/v1";
    for (const key of ENDPOINT_KEYS) {
      const started = buildSpawnEnv({
        ...base,
        callerEnv: env([key, value]),
        model: "m",
        containment: CONTAINED,
      });
      expect([key, isSeatEnvKeyDelivered(key, DELIVERY)]).toEqual([key, started[key] === value]);
    }
  });

  test("is an ordinary variable, never the daemon's own or one the spawn strips", () => {
    expect(ENDPOINT_KEYS.filter((key) => isSeatEnvKeyDelivered(key, DELIVERY))).toEqual([
      "QUILL_BASE_URL",
      "OPENAI_BASE_URL",
      "HOME",
      "NODE_OPTIONS",
      "BUN_OPTIONS",
      "BUN_BE_BUN",
      "NPM_CONFIG_REGISTRY",
      "BUN_INSTALL_CACHE_DIR",
      "PYTHONPATH",
      "CORECLR_PROFILER_PATH_64",
    ]);
  });

  test("configured endpoint delivery agrees with the actual capped launch environment", () => {
    const value = "http://127.0.0.1:8080/v1";
    for (const denylist of [[], ["QUILL_*"], ["NODE_*", "PYTHONPATH", "LD_*", "DYLD_*", "BASH_FUNC_*"]]) {
      for (const key of ENDPOINT_KEYS) {
        const started = buildSpawnEnv({
          ...base,
          callerEnv: env([key, value]),
          model: "m",
          containment: CONTAINED,
          envDenylist: denylist,
        });
        expect([key, isSeatEnvKeyDelivered(key, { ...DELIVERY, denylist })]).toEqual([
          key,
          started[key] === value,
        ]);
      }
    }
  });
});
