import type { AbsolutePath } from "#kernel/absolute-path.ts";

/** Daemon configuration the trust rules read. None of it can come from a spawn frame. */
export interface ProviderTrustSettings {
  /** Execution is generic unless the operator opts into the legacy profile allowlist. */
  readonly execPolicy?: "any" | "profiles" | undefined;
  /** The daemon's inherited PATH, used when a launch supplies none. */
  readonly searchPath?: string | undefined;
  /** `SEATD_SEAT_PATH`, when the operator overrides both lookup and the seat's PATH. */
  readonly seatPath?: string | undefined;
  /** The agent harnesses a spawn may name bare (`server/Dispatch.kt:69`), from the harness profiles. */
  readonly allowlist: readonly string[];
  /**
   * The local harness's file name, from its harness profile. It is trusted only in a trusted
   * directory or at the operator's configured path (`server/Dispatch.kt:90`); undefined: none is.
   */
  readonly localHarnessBasename: string | undefined;
  /** `SEATD_LOCAL_HARNESS_BIN`, raw. */
  readonly localHarnessOverride: string | undefined;
  /** `SEATD_PROVIDER_BIN_DIR`, raw. */
  readonly providerBinDirOverride: string | undefined;
  /** The folder holding the daemon's own executable. */
  readonly daemonExecutableDir: string | undefined;
  readonly homeDir: string;
}

/** What the rules need to know about the filesystem. `ExecutableLookup` satisfies it. */
export interface ProviderFileFacts {
  isRegularFile(path: AbsolutePath): boolean;
  /** Executable regular file; optional for existing in-memory filesystem implementations. */
  isExecutableFile?(path: AbsolutePath): boolean;
  isDirectory(path: AbsolutePath): boolean;
  /** The path with every symlink in it followed; undefined when it cannot be followed to something. */
  realPathOf(path: AbsolutePath): AbsolutePath | undefined;
}

export interface ProviderTrustContext {
  readonly settings: ProviderTrustSettings;
  readonly files: ProviderFileFacts;
}

export type ProviderVerdict =
  /** `isShell` marks a trusted login shell, which the shell-seat submit wall refuses. */
  | { readonly kind: "trusted"; readonly executable: AbsolutePath; readonly isShell: boolean }
  | { readonly kind: "notAllowlisted" }
  | { readonly kind: "notResolvable" }
  /** An agent whose file is a login shell under another name, which runs only as the shell provider. */
  | { readonly kind: "loginShell" };

/** A launch resolves relative paths and PATH components in its process working directory. */
export interface ProviderLaunchOptions {
  readonly workDir: AbsolutePath;
  readonly env: Readonly<Record<string, string>>;
}
