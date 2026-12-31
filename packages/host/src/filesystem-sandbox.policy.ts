import { isPathWithin, normalizeAbsolutePath } from "./confinement.port.ts";

type SealedTargetKind = "directory" | "file" | "missing";

interface ResolvedSealedPath {
  readonly requestedPath: string;
  readonly realPath: string;
  readonly kind: SealedTargetKind;
}

type FilesystemSandboxNetwork = "inherit" | "none";

interface FilesystemSandboxSpec {
  readonly backend: "linux-bwrap" | "darwin-sandbox-exec";
  readonly sandboxExecutable: string;
  readonly innerArgv: readonly string[];
  readonly cwd: string;
  readonly readOnlyPaths?: readonly string[] | undefined;
  readonly existingScratchDirs: readonly string[];
  readonly readableTmpPaths?: readonly string[] | undefined;
  readonly scratchTmpDir?: string | undefined;
  readonly sealedTargets: readonly ResolvedSealedPath[];
  readonly isWritableCwd?: boolean | undefined;
  readonly canWriteTmp?: boolean | undefined;
  readonly shouldClearEnv?: boolean | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly network?: FilesystemSandboxNetwork | undefined;
}

interface DarwinFilesystemSeatbeltOptions {
  readonly readOnlyPaths?: readonly string[] | undefined;
  readonly sealedTargets: readonly ResolvedSealedPath[];
  readonly cwd?: string | undefined;
  readonly isWritableCwd?: boolean | undefined;
  readonly canWriteTmp?: boolean | undefined;
  readonly scratchTmpDir?: string | undefined;
  readonly network?: FilesystemSandboxNetwork | undefined;
}

const UNSAFE_SBPL = /["\\\r\n\0]/u;

/** Masks go on real paths: bwrap can't mount on a symlink, and a link to a masked path meets the mask. */
function sealedMounts(
  targets: readonly ResolvedSealedPath[],
): ReadonlyMap<string, Exclude<SealedTargetKind, "missing">> {
  const rawMounts = new Map<string, Exclude<SealedTargetKind, "missing">>();
  for (const target of targets) {
    if (target.kind !== "missing") {
      rawMounts.set(normalizeAbsolutePath(target.realPath), target.kind);
    }
  }
  const directoryRoots = [...rawMounts.entries()]
    .filter(([, kind]) => kind === "directory")
    .map(([mountPath]) => mountPath);
  const mounts = new Map<string, Exclude<SealedTargetKind, "missing">>();
  for (const [mountPath, kind] of rawMounts) {
    const isCoveredByParentDir = directoryRoots.some(
      (dirRoot) => dirRoot !== mountPath && isPathWithin(mountPath, dirRoot),
    );
    if (!isCoveredByParentDir) {
      mounts.set(mountPath, kind);
    }
  }
  return mounts;
}

function appendReadableTmpMounts(args: string[], spec: FilesystemSandboxSpec): void {
  const candidates = [
    ...new Set([spec.cwd, ...(spec.readableTmpPaths ?? [])].map(normalizeAbsolutePath)),
  ].toSorted();
  for (const path of candidates) {
    if (path.startsWith("/tmp/")) {
      args.push("--ro-bind", path, path);
    }
  }
}

function buildLinuxFilesystemBwrapLaunch(spec: FilesystemSandboxSpec): readonly string[] {
  const normalizedCwd = normalizeAbsolutePath(spec.cwd);
  const args: string[] = [spec.sandboxExecutable, "--die-with-parent", "--new-session", "--unshare-pid"];
  if (spec.network === "none") {
    args.push("--unshare-net");
  }
  args.push("--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp");

  appendReadableTmpMounts(args, spec);

  if (spec.isWritableCwd === true) {
    args.push("--bind", normalizedCwd, normalizedCwd);
  }

  for (const path of spec.readOnlyPaths ?? []) {
    args.push("--ro-bind", path, path);
  }
  for (const scratchSubdir of spec.existingScratchDirs) {
    args.push("--tmpfs", normalizeAbsolutePath(scratchSubdir));
  }

  for (const [mountPath, kind] of sealedMounts(spec.sealedTargets)) {
    if (kind === "directory") {
      args.push("--tmpfs", mountPath, "--remount-ro", mountPath);
    } else {
      args.push("--ro-bind", "/dev/null", mountPath);
    }
  }

  args.push("--chdir", normalizedCwd);
  if (spec.shouldClearEnv === true) {
    args.push("--clearenv");
  }
  if (spec.env !== undefined) {
    for (const [envKey, envValue] of Object.entries(spec.env)) {
      args.push("--setenv", envKey, envValue);
    }
  }
  args.push("--", ...spec.innerArgv);
  return args;
}

function sbplQuote(rawPath: string): string {
  if (UNSAFE_SBPL.test(rawPath)) {
    throw new Error(`Unsafe character in sandbox path: ${rawPath}`);
  }
  return `"${rawPath}"`;
}

function darwinVariants(rawPath: string): readonly string[] {
  const normalized = normalizeAbsolutePath(rawPath);
  const variants = new Set<string>([normalized]);
  if (normalized.startsWith("/tmp/") || normalized === "/tmp") {
    variants.add(`/private${normalized}`);
  } else if (normalized.startsWith("/private/tmp/") || normalized === "/private/tmp") {
    variants.add(normalized.slice("/private".length));
  }
  if (normalized.startsWith("/var/") || normalized === "/var") {
    variants.add(`/private${normalized}`);
  } else if (normalized.startsWith("/private/var/") || normalized === "/private/var") {
    variants.add(normalized.slice("/private".length));
  }
  return [...variants];
}

function darwinWritableFilters(options: DarwinFilesystemSeatbeltOptions): Set<string> {
  const writableFilters = new Set<string>([
    '(literal "/dev/null")',
    '(literal "/dev/zero")',
    '(literal "/dev/dtracehelper")',
  ]);
  if (options.canWriteTmp === true) {
    for (const variant of darwinVariants("/tmp")) {
      writableFilters.add(`(subpath ${sbplQuote(variant)})`);
    }
  }
  const trimmedScratch = options.scratchTmpDir?.trim() ?? "";
  if (trimmedScratch.startsWith("/")) {
    for (const variant of darwinVariants(trimmedScratch)) {
      writableFilters.add(`(subpath ${sbplQuote(variant)})`);
    }
  }
  const trimmedCwd = options.cwd?.trim() ?? "";
  if (options.isWritableCwd === true && trimmedCwd.startsWith("/")) {
    for (const variant of darwinVariants(trimmedCwd)) {
      writableFilters.add(`(subpath ${sbplQuote(variant)})`);
    }
  }
  return writableFilters;
}

function buildDarwinFilesystemSeatbeltProfile(options: DarwinFilesystemSeatbeltOptions): string {
  const deniedPaths = new Set<string>();
  for (const target of options.sealedTargets) {
    for (const candidate of [target.requestedPath, target.realPath]) {
      for (const variant of darwinVariants(candidate)) {
        deniedPaths.add(variant);
      }
    }
  }
  const writableFilters = darwinWritableFilters(options);
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* ${[...writableFilters].join(" ")})`,
  ];
  if (options.network === "none") {
    lines.push("(deny network-*)");
  }
  for (const path of options.readOnlyPaths ?? []) {
    lines.push(`(deny file-write* (subpath ${sbplQuote(path)}))`);
  }
  if (deniedPaths.size > 0) {
    const filters = [...deniedPaths].map((entry) => `(subpath ${sbplQuote(entry)})`).join(" ");
    lines.push(`(deny file-read* ${filters})`);
    lines.push(`(deny file-write* ${filters})`);
  }
  return lines.join("\n");
}

function buildFilesystemSandboxCommand(spec: FilesystemSandboxSpec): readonly string[] {
  if (spec.backend === "linux-bwrap") {
    return buildLinuxFilesystemBwrapLaunch(spec);
  }
  return [
    spec.sandboxExecutable,
    "-p",
    buildDarwinFilesystemSeatbeltProfile({
      sealedTargets: spec.sealedTargets,
      cwd: spec.cwd,
      isWritableCwd: spec.isWritableCwd,
      canWriteTmp: spec.canWriteTmp,
      scratchTmpDir: spec.scratchTmpDir,
      network: spec.network,
      readOnlyPaths: spec.readOnlyPaths,
    }),
    ...spec.innerArgv,
  ];
}

export type { ResolvedSealedPath, SealedTargetKind };
export { buildDarwinFilesystemSeatbeltProfile, buildFilesystemSandboxCommand };
