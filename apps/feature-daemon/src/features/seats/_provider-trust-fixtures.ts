import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { defaults } from "./_provider-trust-filesystem.ts";
import type { ProviderTrustSettings, ProviderVerdict } from "./provider-trust.policy.ts";

function trusted(executable: string, isShell = false): ProviderVerdict {
  const parsed = parseAbsolutePath(executable);
  if (!parsed.ok) {
    throw new Error(`bad path in test: ${executable}`);
  }
  return { kind: "trusted", executable: parsed.value, isShell };
}

export interface Row {
  readonly name: string;
  readonly provider: string;
  readonly settings: ProviderTrustSettings;
  readonly expected: ProviderVerdict;
}

// Ported from legacy server/Dispatch.kt:148-280 (isAllowedProvider, resolveTrustedProviderExecutable,
// providerBinDirOverride, isHardenedProviderDir) and its pty/TrustedProviderResolutionTest.kt.
export const bareNames: readonly Row[] = [
  {
    name: "an allowlisted bare name resolves in the first trusted directory holding it",
    provider: "claude",
    settings: defaults,
    expected: trusted("/usr/local/bin/claude"),
  },
  {
    name: "the other default harness resolves too",
    provider: "codex",
    settings: defaults,
    expected: trusted("/usr/bin/codex"),
  },
  {
    name: "a bare name off the allowlist is refused, even when it exists",
    provider: "python3",
    settings: defaults,
    expected: { kind: "notAllowlisted" },
  },
  {
    name: "an empty provider is refused",
    provider: "",
    settings: defaults,
    expected: { kind: "notAllowlisted" },
  },
  {
    name: "an allowlisted name with no file anywhere trusted is not resolvable",
    provider: "gemini",
    settings: { ...defaults, allowlist: ["gemini"] },
    expected: { kind: "notResolvable" },
  },
  {
    name: "an allowlisted name found only in Homebrew's user-owned folder is not resolvable",
    provider: "aider",
    settings: { ...defaults, allowlist: ["aider"] },
    expected: { kind: "notResolvable" },
  },
];

export const shells: readonly Row[] = [
  {
    name: "a trusted shell by absolute path runs as a shell seat",
    provider: "/bin/bash",
    settings: defaults,
    expected: trusted("/bin/bash", true),
  },
  {
    name: "a shell outside the trusted directories is refused",
    provider: "/tmp/evil/bash",
    settings: defaults,
    expected: { kind: "notAllowlisted" },
  },
  {
    name: "a shell in Homebrew's user-owned folder is refused",
    provider: "/opt/homebrew/bin/zsh",
    settings: defaults,
    expected: { kind: "notAllowlisted" },
  },
  {
    name: "a known shell name that is not a file is refused",
    provider: "/bin/fish",
    settings: defaults,
    expected: { kind: "notAllowlisted" },
  },
];

export const localHarnesses: readonly Row[] = [
  {
    name: "the local harness in a trusted directory is trusted",
    provider: "/usr/bin/openclaw",
    settings: defaults,
    expected: trusted("/usr/bin/openclaw"),
  },
  {
    name: "the local harness in Homebrew's user-owned folder is refused",
    provider: "/opt/homebrew/bin/openclaw",
    settings: defaults,
    expected: { kind: "notAllowlisted" },
  },
  {
    name: "the local harness elsewhere is refused without the operator's override",
    provider: "/opt/harness/openclaw",
    settings: defaults,
    expected: { kind: "notAllowlisted" },
  },
  {
    name: "the local harness elsewhere is trusted at exactly the override path, trimmed",
    provider: "/opt/harness/openclaw",
    settings: { ...defaults, localHarnessOverride: "  /opt/harness/openclaw  " },
    expected: trusted("/opt/harness/openclaw"),
  },
  {
    name: "the local harness is known by the file name its settings give, and no other",
    provider: "/usr/bin/python3",
    settings: { ...defaults, localHarnessBasename: "python3" },
    expected: trusted("/usr/bin/python3"),
  },
  {
    name: "with no local harness named, no path is trusted as one",
    provider: "/usr/bin/openclaw",
    settings: { ...defaults, localHarnessBasename: undefined },
    expected: { kind: "notAllowlisted" },
  },
  {
    name: "any other absolute path is refused",
    provider: "/usr/bin/python3",
    settings: defaults,
    expected: { kind: "notAllowlisted" },
  },
];

export const searchRoots: readonly Row[] = [
  {
    name: "a hardened provider directory override is searched first",
    provider: "claude",
    settings: { ...defaults, providerBinDirOverride: "/srv/providers" },
    expected: trusted("/srv/providers/claude"),
  },
  {
    name: "a relative override is ignored, so the caller's cwd never resolves a provider",
    provider: "claude",
    settings: { ...defaults, providerBinDirOverride: "srv/providers" },
    expected: trusted("/usr/local/bin/claude"),
  },
  {
    name: "an override with a dot segment is ignored",
    provider: "claude",
    settings: { ...defaults, providerBinDirOverride: "/srv/./providers" },
    expected: trusted("/usr/local/bin/claude"),
  },
  {
    name: "an override with a trailing slash is ignored",
    provider: "claude",
    settings: { ...defaults, providerBinDirOverride: "/srv/providers/" },
    expected: trusted("/usr/local/bin/claude"),
  },
  {
    name: "an override under a seat-writable home tree is ignored",
    provider: "claude",
    settings: { ...defaults, providerBinDirOverride: "/home/u/.local/bin" },
    expected: trusted("/usr/local/bin/claude"),
  },
  {
    name: "an override that is not a directory is ignored",
    provider: "claude",
    settings: { ...defaults, providerBinDirOverride: "/srv/missing" },
    expected: trusted("/usr/local/bin/claude"),
  },
  {
    name: "the daemon's own folder is searched when hardened",
    provider: "claude",
    settings: { ...defaults, daemonExecutableDir: "/opt/seatd" },
    expected: trusted("/opt/seatd/claude"),
  },
  {
    name: "the daemon's own folder under a home package tree is not trusted",
    provider: "claude",
    settings: { ...defaults, daemonExecutableDir: "/home/u/.bun/bin" },
    expected: trusted("/usr/local/bin/claude"),
  },
  {
    name: "an allowlisted absolute path resolves inside the override directory",
    provider: "/srv/providers/claude",
    settings: { ...defaults, allowlist: ["/srv/providers/claude"], providerBinDirOverride: "/srv/providers" },
    expected: trusted("/srv/providers/claude"),
  },
  {
    name: "an allowlisted absolute path outside every trusted directory is not resolvable",
    provider: "/home/u/.local/bin/claude",
    settings: { ...defaults, allowlist: ["/home/u/.local/bin/claude"] },
    expected: { kind: "notResolvable" },
  },
];

export const symlinks: readonly Row[] = [
  {
    name: "an agent whose file links to a login shell is refused, whatever name links to it",
    provider: "quill",
    settings: { ...defaults, allowlist: ["quill"], providerBinDirOverride: "/srv/providers" },
    expected: { kind: "loginShell" },
  },
  {
    name: "an agent linked through other links to a shell in any folder is refused, in any case",
    provider: "Bash",
    settings: { ...defaults, allowlist: ["Bash"], providerBinDirOverride: "/srv/providers" },
    expected: { kind: "loginShell" },
  },
  {
    name: "the local harness at the operator's path is refused when it links to a login shell",
    provider: "/opt/linked/openclaw",
    settings: { ...defaults, localHarnessOverride: "/opt/linked/openclaw" },
    expected: { kind: "loginShell" },
  },
  {
    name: "an agent whose file links to a build of itself is trusted at the path as written",
    provider: "codex",
    settings: { ...defaults, providerBinDirOverride: "/srv/providers" },
    expected: trusted("/srv/providers/codex"),
  },
  {
    name: "a trusted shell that links to another shell runs as a shell, at the path as written",
    provider: "/bin/sh",
    settings: defaults,
    expected: trusted("/bin/sh", true),
  },
];
