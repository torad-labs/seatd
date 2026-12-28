import type { RentalHostCheckOptions, RentalHostVerdict } from "./review.types.ts";

const RENTAL_PROVIDERS = new Set(["cloudrift", "vast", "vastai", "runpod", "lambda", "colab", "paperspace"]);
const RENTAL_ENV_PREFIXES = ["CLOUDRIFT_", "VAST_", "RUNPOD_", "COLAB_"] as const;
const RENTAL_TRUTHY = new Set(["1", "true", "yes", "on", "rental"]);
const RENTAL_HOSTNAME = /(?:^|[-_.])(?:cloudrift|vast|runpod|colab|paperspace)(?:$|[-_.\d])/iu;

function refused(detail: string): RentalHostVerdict {
  return { isAllowed: false, reason: "rental-host-refused", detail };
}

function checkRentalEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): RentalHostVerdict | undefined {
  for (const flagName of ["RIG_RENTAL", "RIG_IS_RENTAL"] as const) {
    const rawFlag = env[flagName]?.trim().toLowerCase();
    if (rawFlag !== undefined && RENTAL_TRUTHY.has(rawFlag)) {
      return refused(`environment variable ${flagName}=${env[flagName]} marks a rental worker`);
    }
  }
  const provider = (env.RIG_PROVIDER ?? env.RIG_HOST_PROVIDER ?? "").trim().toLowerCase();
  if (provider.length > 0 && RENTAL_PROVIDERS.has(provider)) {
    return refused(`rental provider '${provider}' is not permitted to run Claude Code or Splice sessions`);
  }
  for (const [envName, envValue] of Object.entries(env)) {
    const isSet = envValue !== undefined && envValue.trim().length > 0;
    if (isSet && RENTAL_ENV_PREFIXES.some((prefix) => envName.startsWith(prefix))) {
      return refused(`rental environment marker '${envName}' detected on host`);
    }
  }
  return undefined;
}

function checkHostnameAllowlist(
  hostname: string,
  allowedHosts: readonly string[] | undefined,
): RentalHostVerdict | undefined {
  if (hostname.length > 0 && RENTAL_HOSTNAME.test(hostname)) {
    return refused(`hostname '${hostname}' matches rental machine naming`);
  }
  if (allowedHosts !== undefined && allowedHosts.length > 0) {
    const allowed = new Set(allowedHosts.map((entry) => entry.trim().toLowerCase()));
    const normalizedHost = hostname.toLowerCase();
    if (normalizedHost.length === 0 || !allowed.has(normalizedHost)) {
      return refused(`hostname '${hostname || "<unknown>"}' is outside owned allowedHosts`);
    }
  }
  return undefined;
}

function detectRentalHost(
  env: Readonly<Record<string, string | undefined>>,
  options?: RentalHostCheckOptions,
): RentalHostVerdict {
  if (options?.isMarkedRental === true) {
    return refused(
      "host is explicitly marked as a rental; Claude Code and Splice sessions never run on rentals",
    );
  }
  const envRefusal = checkRentalEnvironment(env);
  if (envRefusal !== undefined) {
    return envRefusal;
  }
  const hostname = (options?.hostname ?? env.HOSTNAME ?? "").trim();
  const hostRefusal = checkHostnameAllowlist(hostname, options?.allowedHosts);
  if (hostRefusal !== undefined) {
    return hostRefusal;
  }
  return { isAllowed: true };
}

export { detectRentalHost };
