import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { ISOLATION_PROFILE_NAME } from "#kernel/isolation.ts";
import { isJsonRecord } from "#kernel/json-shape.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { absolute, exact, fieldsOf, requireRestrictivePolicy } from "./isolation-config.policy.ts";
import type { IsolationFiles, ProfileSource } from "./seat-isolation.port.ts";
import type { OpenShellProfile } from "./seat-isolation.types.ts";

const PLATFORMS = ["linux-x64", "linux-arm64", "darwin-arm64"];
function isolationProfiles(
  files: IsolationFiles,
  host: { readonly platform: string; readonly home: string },
): ReadonlyMap<string, OpenShellProfile> {
  const profiles = new Map<string, OpenShellProfile>();
  const raw = files.read();
  if (raw === undefined) {
    return profiles;
  }
  const config = exact(raw, ["version", "openshell"]);
  const spec = exact(config.openshell, [
    "isEnabled",
    "executable",
    "configDir",
    "supportedPlatforms",
    "profiles",
  ]);
  if (config.version !== 1 || typeof spec.isEnabled !== "boolean") {
    throw new Error("invalid isolation version or enable flag");
  }
  if (spec.isEnabled === false) {
    return profiles;
  }
  const platforms = spec.supportedPlatforms;
  if (
    !(Array.isArray(platforms) && platforms.includes(host.platform)) ||
    platforms.some((entry) => !PLATFORMS.includes(entry))
  ) {
    throw new Error("unsupported OpenShell platform");
  }
  const executable = parseAbsolutePath(absolute(spec.executable));
  if (!(executable.ok && isJsonRecord(spec.profiles))) {
    throw new Error("invalid profiles");
  }
  files.executable(executable.value);
  const directory: { configDir?: string } = {};
  if (spec.configDir !== undefined) {
    directory.configDir = absolute(spec.configDir);
  }
  for (const [name, value] of Object.entries(spec.profiles)) {
    if (!ISOLATION_PROFILE_NAME.test(name)) {
      throw new Error("invalid profile name");
    }
    const fields = fieldsOf(value);
    const policy = files.policy(fields.policy);
    requireRestrictivePolicy(policy.parsed);
    const resolved = {
      ...fields,
      ...directory,
      home: host.home,
      executable: executable.value,
      policyHash: policy.hash,
    };
    profiles.set(name, { ...resolved, configRevision: files.digest(JSON.stringify(resolved)) });
  }
  return profiles;
}

export function profileSource(
  files: IsolationFiles,
  host: { readonly logger: Logger; readonly platform: string; readonly home: string },
): ProfileSource {
  let snapshot: ReadonlyMap<string, OpenShellProfile> = new Map();
  function reload(): void {
    try {
      snapshot = isolationProfiles(files, host);
    } catch (error) {
      let kind = "unknown";
      if (error instanceof Error) {
        kind = error.name;
      }
      host.logger.warn("invalid isolation configuration; keeping previous OpenShell profiles", {
        kind,
      });
    }
  }
  reload();
  return { reload, get: (name: string): OpenShellProfile | undefined => snapshot.get(name) };
}
