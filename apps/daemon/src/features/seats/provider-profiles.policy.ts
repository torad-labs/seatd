import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { ProviderFileFacts, ProviderTrustContext, ProviderVerdict } from "./provider-trust.types.ts";

// The legacy program restrictions exist only behind SEATD_EXEC_POLICY=profiles.
/**
 * Directories only root can write on Linux, the only places a provider is found without
 * configuration (`server/Dispatch.kt:107`). The legacy also listed `/opt/homebrew/bin`, which is
 * macOS's Homebrew folder, owned by the user. The lookup checks no ownership, so trusting it would
 * trust a program anyone running as that user can replace. seatd runs on Linux only, so it is gone.
 */
const TRUSTED_EXEC_DIRS: readonly string[] = ["/usr/bin", "/bin", "/usr/local/bin"];

/** One or more slashes at the end of a path. */
const TRAILING_SLASHES = /\/+$/u;

/** The operator's login shells, which a shell seat runs instead of a harness (`server/Dispatch.kt:110`). */
const TRUSTED_SHELL_BASENAMES: readonly string[] = ["bash", "sh", "zsh", "fish", "dash", "ksh"];

/** Package-manager trees under the home folder a seat can write, never a provider root (`server/Dispatch.kt:260-272`). */
const HOME_PROVIDER_BLOCKLIST_SEGMENTS: readonly string[] = [
  ".local",
  ".nvm",
  ".cargo",
  ".npm",
  ".bun",
  ".volta",
  ".asdf",
  ".fnm",
  ".sdkman",
  "node_modules",
];

function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function dirnameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  if (slash < 0) {
    return path;
  }
  return path.slice(0, slash);
}

function trimTrailingSlashes(path: string): string {
  return path.replace(TRAILING_SLASHES, "");
}

function isRegularFile(path: string, files: ProviderFileFacts): boolean {
  const parsed = parseAbsolutePath(path);
  return parsed.ok && files.isRegularFile(parsed.value);
}

/** An absolute path with no `.`, `..`, empty segment, trailing slash or colon (`server/Dispatch.kt:234-235`). */
function isAbsoluteCanonicalDir(dir: string): boolean {
  return (
    dir.startsWith("/") &&
    !dir.includes(":") &&
    dir
      .split("/")
      .slice(1)
      .every((segment) => segment.length > 0 && segment !== "." && segment !== "..")
  );
}

function isSeatWritableHomeTree(dir: string, homeDir: string): boolean {
  const home = trimTrailingSlashes(homeDir);
  if (home.length === 0) {
    return false;
  }
  return HOME_PROVIDER_BLOCKLIST_SEGMENTS.some((segment) => {
    const root = `${home}/${segment}`;
    return dir === root || dir.startsWith(`${root}/`);
  });
}

/** Outside every seat-writable home tree, and an existing directory (`server/Dispatch.kt:243-258`). */
function isHardenedProviderDir(dir: string, context: ProviderTrustContext): boolean {
  if (isSeatWritableHomeTree(trimTrailingSlashes(dir), context.settings.homeDir)) {
    return false;
  }
  const parsed = parseAbsolutePath(dir);
  return parsed.ok && context.files.isDirectory(parsed.value);
}

function providerBinDirOverride(context: ProviderTrustContext): string | undefined {
  const dir = context.settings.providerBinDirOverride?.trim();
  if (dir === undefined || dir.length === 0) {
    return undefined;
  }
  if (isAbsoluteCanonicalDir(dir) && isHardenedProviderDir(dir, context)) {
    return dir;
  }
  return undefined;
}

function daemonExecutableDir(context: ProviderTrustContext): string | undefined {
  const dir = context.settings.daemonExecutableDir;
  if (dir !== undefined && dir.length > 0 && isHardenedProviderDir(dir, context)) {
    return dir;
  }
  return undefined;
}

function trustedProviderDirs(context: ProviderTrustContext): readonly string[] {
  const configured = [providerBinDirOverride(context), daemonExecutableDir(context)];
  return [...configured.filter((dir): dir is string => dir !== undefined), ...TRUSTED_EXEC_DIRS];
}

/** An absolute path to a known shell, in a trusted directory, that is a file (`server/Dispatch.kt:163-169`). */
function isTrustedShellPath(provider: string, files: ProviderFileFacts): boolean {
  return (
    provider.startsWith("/") &&
    isLoginShellName(basenameOf(provider)) &&
    TRUSTED_EXEC_DIRS.includes(dirnameOf(provider)) &&
    isRegularFile(provider, files)
  );
}

/** The local harness in a trusted directory, or at exactly the operator's configured path (`server/Dispatch.kt:148-156`). */
function isTrustedLocalHarnessPath(provider: string, context: ProviderTrustContext): boolean {
  const basename = context.settings.localHarnessBasename;
  if (basename === undefined || !provider.startsWith("/") || basenameOf(provider) !== basename) {
    return false;
  }
  if (!isRegularFile(provider, context.files)) {
    return false;
  }
  if (TRUSTED_EXEC_DIRS.includes(dirnameOf(provider))) {
    return true;
  }
  const override = context.settings.localHarnessOverride?.trim();
  return override !== undefined && override.length > 0 && override === provider;
}

function isAllowedProvider(provider: string, context: ProviderTrustContext): boolean {
  if (provider.length === 0) {
    return false;
  }
  return (
    context.settings.allowlist.includes(provider) ||
    provider === context.settings.localHarnessBasename ||
    isTrustedShellPath(provider, context.files) ||
    isTrustedLocalHarnessPath(provider, context)
  );
}

function resolveExecutable(provider: string, context: ProviderTrustContext): string | undefined {
  if (provider.startsWith("/")) {
    const parent = dirnameOf(provider);
    const isInTrustedDir = TRUSTED_EXEC_DIRS.includes(parent) || parent === providerBinDirOverride(context);
    const isResolvable =
      isTrustedLocalHarnessPath(provider, context) ||
      (isInTrustedDir && isRegularFile(provider, context.files));
    if (isResolvable) {
      return provider;
    }
    return undefined;
  }
  return trustedProviderDirs(context)
    .map((dir) => `${trimTrailingSlashes(dir)}/${provider}`)
    .find((candidate) => isRegularFile(candidate, context.files));
}

/**
 * Decides whether a spawn's provider may run, and where its executable is. A bare name must be on
 * the allowlist and is found only in trusted directories, never through a caller's PATH. An
 * absolute path must be a trusted shell or the local harness (`server/Dispatch.kt:171-205`).
 *
 * A trusted shell is known by the path as written. Every other executable runs as an agent, with the
 * agent wake and past the shell seat's submit wall, so the file it resolves to through its links is
 * read too: one whose real name is a login shell's is refused, whatever name or folder links to it.
 * A file that cannot be followed to a real path is not resolvable.
 */
function judgeProfileProvider(provider: string, context: ProviderTrustContext): ProviderVerdict {
  if (!isAllowedProvider(provider, context)) {
    return { kind: "notAllowlisted" };
  }
  const resolved = resolveExecutable(provider, context);
  if (resolved === undefined) {
    return { kind: "notResolvable" };
  }
  const executable = parseAbsolutePath(resolved);
  if (!executable.ok) {
    return { kind: "notResolvable" };
  }
  if (isTrustedShellPath(executable.value, context.files)) {
    return { kind: "trusted", executable: executable.value, isShell: true };
  }
  const realPath = context.files.realPathOf(executable.value);
  if (realPath === undefined) {
    return { kind: "notResolvable" };
  }
  if (isLoginShellName(basenameOf(realPath))) {
    return { kind: "loginShell" };
  }
  return { kind: "trusted", executable: executable.value, isShell: false };
}

/**
 * The PATH a seat runs with: the trusted provider directories, so a `#!/usr/bin/env` interpreter is
 * looked up where a caller cannot plant one (`server/Dispatch.kt:274,363-365`).
 */
function buildTrustedSearchPath(context: ProviderTrustContext): string {
  return trustedProviderDirs(context).join(":");
}

/**
 * Whether a file name is one of the login shells a shell seat runs. Trust runs one only from a trusted
 * system directory, as a shell, behind the shell seat's submit wall, so no harness profile may claim
 * one of these names for an agent (docs/harness-profiles.md section 3).
 */
function isLoginShellName(name: string): boolean {
  return TRUSTED_SHELL_BASENAMES.includes(name);
}

export { buildTrustedSearchPath, judgeProfileProvider };
