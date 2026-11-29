import {
  base,
  CALLER_RUNTIME,
  CONTAINED,
  CONTAINMENT_VARIABLES,
  env,
  IDENTITY,
  type Row,
  TRUSTED_PATH,
} from "./_spawn-env-base.ts";

export const daemonKeyRows: readonly Row[] = [
  {
    name: "the daemon's name, token, PATH and model win over the caller's, under either name",
    request: {
      ...base,
      callerEnv: env(
        ["TORAD_SEAT", "eli-2"],
        ["SEATD_SEAT", "eli-3"],
        ["TORAD_SEAT_TOKEN", "forged"],
        ["SEATD_SEAT_TOKEN", "forged-too"],
        ["PATH", "/tmp/evil"],
        ["TORAD_SEAT_MODEL", "forged"],
        ["SEATD_SEAT_MODEL", "forged-too"],
      ),
      model: "opus",
    },
    expected: env(
      ...IDENTITY,
      ["PATH", TRUSTED_PATH],
      ["SEATD_SEAT_MODEL", "opus"],
      ["TORAD_SEAT_MODEL", "opus"],
    ),
  },
  {
    name: "a model is set under both names alike",
    request: { ...base, model: "opus" },
    expected: env(
      ...IDENTITY,
      ["PATH", TRUSTED_PATH],
      ["SEATD_SEAT_MODEL", "opus"],
      ["TORAD_SEAT_MODEL", "opus"],
    ),
  },
  {
    name: "a blank model leaves both keys absent, never blank",
    request: { ...base, model: "  " },
    expected: env(...IDENTITY, ["PATH", TRUSTED_PATH]),
  },
  {
    name: "no model at all leaves both keys absent, never empty",
    request: base,
    expected: env(...IDENTITY, ["PATH", TRUSTED_PATH]),
  },
  {
    name: "a seat in a scope gets its containment's values over the caller's",
    request: { ...base, containment: CONTAINED, callerEnv: CALLER_RUNTIME },
    expected: env(["CONTAINMENT_RUNTIME", "/run/daemon"], ["CONTAINMENT_BUS", "daemon-bus"], ...IDENTITY, [
      "PATH",
      TRUSTED_PATH,
    ]),
  },
  {
    name: "a variable the containment may set and this launch does not takes no value from the caller",
    request: {
      ...base,
      containment: { variables: CONTAINMENT_VARIABLES, env: env(["CONTAINMENT_RUNTIME", "/run/daemon"]) },
      callerEnv: CALLER_RUNTIME,
    },
    expected: env(["CONTAINMENT_RUNTIME", "/run/daemon"], ...IDENTITY, ["PATH", TRUSTED_PATH]),
  },
  {
    name: "an uncapped seat keeps the caller's values of those variables, and gets none of the containment's",
    request: { ...base, callerEnv: CALLER_RUNTIME },
    expected: env(["CONTAINMENT_RUNTIME", "/run/caller"], ["CONTAINMENT_BUS", "caller-bus"], ...IDENTITY, [
      "PATH",
      TRUSTED_PATH,
    ]),
  },
];
