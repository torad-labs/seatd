import { isDenied, isSeatIdentityKey } from "@seatd/protocol/seatd-environment";
import { DEFAULT_ENV_DENYLIST, SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { isSeatAuthorityKey } from "#kernel/seatd-authority-env.ts";

/**
 * Whether a key names one variable, the whole key. An environment entry is `name=value` and its name ends
 * at the first `=`, so a key `PATH=/tmp/x` with the value `:/usr/bin` is the entry `PATH=/tmp/x:/usr/bin`,
 * and a reader that takes the first `PATH` gets the caller's, after every check below compared the whole key
 * and passed it. An empty key names no variable. `f87e8f6` and the legacy (`server/Dispatch.kt:345`) let both
 * through. A NUL needs no check here: `Bun.spawn` refuses one in the key or value of an entry that reaches
 * the seat, so the launch fails and nothing runs. An entry this filter drops never reaches `Bun.spawn`, so a
 * NUL in it changes nothing.
 */
function isOneVariableName(key: string): boolean {
  return key.length > 0 && !key.includes("=") && !key.includes("\u0000");
}

/**
 * A caller's key reaches the seat when it names one variable, the configurable denylist admits it, and it is no
 * authority of seatd's. The denylist an operator sets replaces the default one, and never that last check, so no
 * setting lets a seat inherit seatd's identity, tokens or settings under any of their names. The service manager's
 * variables are the daemon's too: the config adds them to the denylist a spawn is given, as the host's platform names
 * them (`HostService.ownVariables`, .dev/plans/macos-support milestone 05).
 */
function isCallerAdmittedKey(key: string, denylist: readonly string[] = DEFAULT_ENV_DENYLIST): boolean {
  return isOneVariableName(key) && !isDenied(key, denylist) && !isSeatAuthorityKey(key);
}

/**
 * A non-blank model, or none. The lineage's model id, which fills a blank one, was taken in the
 * spawn's parse (`server/Dispatch.kt:374-385`; docs/architecture.md section 1.2).
 */
function seatModelOf(request: SpawnEnvRequest): string | undefined {
  if (request.model !== undefined && request.model.trim().length > 0) {
    return request.model;
  }
  return undefined;
}

/**
 * What a seat's containment sets on its program (`pty/Lifecycle.kt:432-454`): every variable it may set, which no
 * caller's value reaches, and the values its launch sets.
 */
export interface ContainmentEnv {
  readonly variables: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export interface SpawnEnvRequest {
  /** The seat's own name, so tooling inside the seat (a landing or guard tool) names the same seat. */
  readonly seatName: string;
  /** The spawn frame's `env`, untrusted. */
  readonly callerEnv: Readonly<Record<string, string>>;
  /** The seat's freshly minted token. */
  readonly seatToken: string;
  /** The spawn's model, which the parse already filled from protocol 1's `policyLineage.modelId`. */
  readonly model: string | undefined;
  /** The launch PATH, already chosen from the operator override, caller, or daemon. */
  readonly trustedSearchPath: string;
  /** Omitted uses LD_*, DYLD_* and BASH_FUNC_*. An empty list permits all ordinary variables. */
  readonly envDenylist?: readonly string[] | undefined;
  /** What the seat's containment sets, when it runs in a scope; undefined for an uncapped seat. */
  readonly containment: ContainmentEnv | undefined;
}

/**
 * Whether a value set under this key in the environment a seat starts from reaches the seat as it was
 * set: the spawn admits the key, and neither the daemon nor any containment sets it. A harness profile reads its
 * endpoint from a key like this, or the endpoint it promises would never reach its harness.
 */
export function isSeatEnvKeyDelivered(
  key: string,
  options: {
    readonly denylist?: readonly string[] | undefined;
    readonly containmentVariables: readonly string[];
  },
): boolean {
  return (
    isCallerAdmittedKey(key, options.denylist ?? DEFAULT_ENV_DENYLIST) &&
    key !== "PATH" &&
    !options.containmentVariables.includes(key)
  );
}

/**
 * What a pipe seat's caller sets over its own environment (docs/architecture.md): the seat's identity, and for a
 * capped seat the variables its launch names, which its scope's wrapper needs. The caller's environment is
 * otherwise the program's as it was given, so nothing of it reaches the daemon.
 */
export function pipeSeatEnvOf(
  env: Readonly<Record<string, string>>,
  launchKeys: readonly string[],
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => isSeatIdentityKey(key) || launchKeys.includes(key)),
  );
}

/**
 * Caller variables pass through the configurable denylist, except identity, daemon/service authority,
 * a harness session's own keys and invalid keys. The daemon alone sets seat identity and what a seat's containment
 * sets.
 */
export function buildSpawnEnv(request: SpawnEnvRequest): Readonly<Record<string, string>> {
  const env = new Map<string, string>(
    Object.entries(request.callerEnv).filter(([key]) => isCallerAdmittedKey(key, request.envDenylist)),
  );
  const setBoth = (
    variable: { readonly current: string; readonly former: readonly string[] },
    value: string,
  ): void => {
    for (const name of [variable.current, ...variable.former]) {
      env.set(name, value);
    }
  };
  // Advisory identity: the whoami verb over the seat's token is the authority; this saves the
  // round trip for tools that only need the name (agreed with the tools that read it, 2026-10-17).
  setBoth(SEATD_VARIABLE.seat, request.seatName);
  setBoth(SEATD_VARIABLE.seatToken, request.seatToken);
  env.set("PATH", request.trustedSearchPath);
  const model = seatModelOf(request);
  if (model !== undefined) {
    setBoth(SEATD_VARIABLE.seatModel, model);
  }
  const { containment } = request;
  if (containment !== undefined) {
    // What a seat's containment sets is the daemon's alone, so a caller's value never steers the seat's scope, and
    // one the launch does not set stays unset.
    for (const key of containment.variables) {
      env.delete(key);
    }
    for (const [key, value] of Object.entries(containment.env)) {
      env.set(key, value);
    }
  }
  // fromEntries defines own properties, so a caller's `__proto__` key stays a plain key.
  return Object.fromEntries(env);
}
