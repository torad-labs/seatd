import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { buildTrustedSearchPath, judgeProfileProvider } from "./provider-profiles.policy.ts";
import type { ProviderLaunchOptions, ProviderTrustContext, ProviderVerdict } from "./provider-trust.types.ts";

function executableAt(path: string, context: ProviderTrustContext): AbsolutePath | undefined {
  const parsed = parseAbsolutePath(path);
  if (!parsed.ok) {
    return undefined;
  }
  const isExecutable =
    context.files.isExecutableFile?.(parsed.value) ?? context.files.isRegularFile(parsed.value);
  if (isExecutable) {
    return parsed.value;
  }
  return undefined;
}

function fromWorkDir(path: string, workDir: string): string {
  if (path.length === 0) {
    return workDir;
  }
  if (path.startsWith("/")) {
    return path;
  }
  return `${workDir}/${path}`;
}

function candidatesOf(
  provider: string,
  context: ProviderTrustContext,
  launch: ProviderLaunchOptions | undefined,
): readonly string[] {
  const workDir = launch?.workDir ?? context.settings.homeDir;
  if (provider.includes("/")) {
    return [fromWorkDir(provider, workDir)];
  }
  return buildSeatSearchPath(context, launch?.env ?? {})
    .split(":")
    .map((dir) => `${fromWorkDir(dir, workDir)}/${provider}`);
}

export type {
  ProviderFileFacts,
  ProviderLaunchOptions,
  ProviderTrustContext,
  ProviderTrustSettings,
  ProviderVerdict,
} from "./provider-trust.types.ts";

/** The same PATH is used for command lookup and for the process and its children. */
export function buildSeatSearchPath(
  context: ProviderTrustContext,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (context.settings.seatPath !== undefined) {
    return context.settings.seatPath;
  }
  if (context.settings.execPolicy === "profiles") {
    return buildTrustedSearchPath(context);
  }
  const callerPath = env.PATH;
  if (Object.hasOwn(env, "PATH") && callerPath !== undefined) {
    return callerPath;
  }
  return context.settings.searchPath ?? "/usr/local/bin:/usr/bin:/bin";
}

/**
 * Authorized callers choose their program. Profiles describe optional terminal behavior; only the
 * opt-in profiles policy restricts programs. No argument or executable is interpreted as shell text.
 */
export function judgeProvider(
  provider: string,
  context: ProviderTrustContext,
  launch?: ProviderLaunchOptions,
): ProviderVerdict {
  if (context.settings.execPolicy === "profiles") {
    return judgeProfileProvider(provider, context);
  }
  if (provider.length === 0 || provider.includes("\u0000")) {
    return { kind: "notResolvable" };
  }
  for (const candidate of candidatesOf(provider, context, launch)) {
    const executable = executableAt(candidate, context);
    if (executable !== undefined) {
      return { kind: "trusted", executable, isShell: false };
    }
  }
  return { kind: "notResolvable" };
}

/**
 * The class a spawn is refused under when its provider is not trusted, as it is journaled and answered:
 * `provider <class>: <provider>`. A spawn trust never judged is refused as not allowlisted.
 */
export function refusalClassOf(
  verdict: ProviderVerdict | undefined,
): "not-resolvable" | "login-shell" | "not-allowlisted" {
  switch (verdict?.kind) {
    case "notResolvable":
      return "not-resolvable";
    case "loginShell":
      return "login-shell";
    default:
      return "not-allowlisted";
  }
}
