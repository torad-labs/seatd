import type { ContainmentEnv, SpawnEnvRequest } from "./spawn-env.policy.ts";

/** Builds an environment map from pairs, since its keys are uppercase variable names. */
export const env = (...pairs: readonly (readonly [string, string])[]): Readonly<Record<string, string>> =>
  Object.fromEntries(pairs);

export const TRUSTED_PATH = "/usr/bin:/bin:/usr/local/bin";
export const TOKEN_LENGTH = 64;
export const TOKEN = "a".repeat(TOKEN_LENGTH);
/** The seat's name and token as every seat gets them, under seatd's names and the old ones alike. */
export const IDENTITY: ReadonlyArray<readonly [string, string]> = [
  ["SEATD_SEAT", "eli-1"],
  ["TORAD_SEAT", "eli-1"],
  ["SEATD_SEAT_TOKEN", TOKEN],
  ["TORAD_SEAT_TOKEN", TOKEN],
];

export const base: SpawnEnvRequest = {
  seatName: "eli-1",
  callerEnv: {},
  seatToken: TOKEN,
  model: undefined,
  trustedSearchPath: TRUSTED_PATH,
  containment: undefined,
};

/** The two variables a seat's containment may set, as Linux's sets the user manager's address. */
export const CONTAINMENT_VARIABLES: readonly string[] = ["CONTAINMENT_RUNTIME", "CONTAINMENT_BUS"];

/** A containment that sets both its variables, to the daemon's values. */
export const CONTAINED: ContainmentEnv = {
  variables: CONTAINMENT_VARIABLES,
  env: env(["CONTAINMENT_RUNTIME", "/run/daemon"], ["CONTAINMENT_BUS", "daemon-bus"]),
};

/** A caller's own values of the containment's variables, which would steer the seat's scope elsewhere. */
export const CALLER_RUNTIME = env(["CONTAINMENT_RUNTIME", "/run/caller"], ["CONTAINMENT_BUS", "caller-bus"]);

export interface Row {
  readonly name: string;
  readonly request: SpawnEnvRequest;
  readonly expected: Readonly<Record<string, string>>;
}
