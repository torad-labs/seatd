import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { resolvedProgram } from "../confined-program.ts";
import { type ConfinementLaunchSpec, isPathWithin } from "../confinement.port.ts";

const SYSTEM_RO_BINDS = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/lib32"] as const;
const ETC_RO_BINDS = [
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/alternatives",
  "/etc/ssl",
  "/etc/ca-certificates",
] as const;

/**
 * What is really there at each denied path that exists, a symbolic link's target in place of the link: bwrap mounts
 * nothing on a link. A path inside another comes first, since nothing can be mounted inside one already covered.
 */
function deniedTargets(denied: readonly string[]): readonly string[] {
  const real = denied.filter((path) => existsSync(path)).map((path) => realpathSync(path));
  return [...new Set(real)].toSorted().toReversed();
}

/** Covers `target` with an empty folder nobody can write, or a file with a device that a sandbox may not open. */
function appendMask(args: string[], target: string, isDirectory: boolean): void {
  if (isDirectory) {
    args.push("--tmpfs", target, "--remount-ro", target);
  } else {
    args.push("--ro-bind", "/dev/null", target);
  }
}

/** Shows the host's `path` at the same path, less every denied target inside it; not at all when it is inside one. */
function appendReadOnlyBind(args: string[], path: string, targets: readonly string[]): void {
  const source = realpathSync(path);
  if (targets.some((target) => isPathWithin(source, target))) {
    return;
  }
  args.push("--ro-bind", path, path);
  for (const target of targets.filter((entry) => isPathWithin(entry, source))) {
    appendMask(args, `${path}${target.slice(source.length)}`, lstatSync(target).isDirectory());
  }
}

function appendExtraReadOnlyMounts(
  args: string[],
  extraPaths: readonly string[],
  targets: readonly string[],
): void {
  const mounted = new Set<string>();
  for (const extraPath of extraPaths) {
    if (extraPath.startsWith("/") && existsSync(extraPath)) {
      const realExtra = realpathSync(extraPath);
      if (!(isUnderSystemTree(realExtra) || mounted.has(realExtra))) {
        mounted.add(realExtra);
        appendReadOnlyBind(args, realExtra, targets);
      }
      if (extraPath !== realExtra && !(isUnderSystemTree(extraPath) || mounted.has(extraPath))) {
        mounted.add(extraPath);
        appendReadOnlyBind(args, extraPath, targets);
      }
    }
  }
}

function appendSystemMounts(args: string[], targets: readonly string[]): void {
  for (const mountPath of SYSTEM_RO_BINDS) {
    if (existsSync(mountPath)) {
      const stat = lstatSync(mountPath);
      if (stat.isSymbolicLink()) {
        args.push("--symlink", readlinkSync(mountPath), mountPath);
      } else {
        appendReadOnlyBind(args, mountPath, targets);
      }
    }
  }
  for (const etcPath of ETC_RO_BINDS) {
    if (existsSync(etcPath)) {
      appendReadOnlyBind(args, etcPath, targets);
    }
  }
}

function isUnderSystemTree(path: string): boolean {
  return SYSTEM_RO_BINDS.some((prefix) => isPathWithin(path, prefix));
}

function appendExecutableBind(args: string[], executable: string, denied: readonly string[]): void {
  if (!(executable.startsWith("/") && existsSync(executable))) {
    return;
  }
  const real = realpathSync(executable);
  for (const blocked of denied) {
    if (isPathWithin(executable, blocked) || isPathWithin(real, blocked)) {
      throw new Error(`confinement_invalid_spec: executable lies inside denied path ${blocked}`);
    }
  }
  if (!isUnderSystemTree(real)) {
    args.push("--ro-bind", real, real);
  }
  if (executable !== real && !isUnderSystemTree(executable)) {
    args.push("--ro-bind", real, executable);
  }
}

function buildBwrapArgs(
  spec: ConfinementLaunchSpec,
  options: {
    readonly workspace: string;
    readonly denied: readonly string[];
    readonly env: Readonly<Record<string, string>>;
  },
): string[] {
  const targets = deniedTargets(options.denied);
  const args: string[] = ["--unshare-all", "--die-with-parent", "--new-session", "--tmpfs", "/"];
  appendSystemMounts(args, targets);
  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");
  appendExtraReadOnlyMounts(args, spec.readOnlyPaths ?? [], targets);
  args.push("--bind", options.workspace, options.workspace);
  const [program = "", ...programArgs] = spec.argv;
  const executable = resolvedProgram(program, options.env.PATH);
  appendExecutableBind(args, executable, options.denied);
  args.push("--chdir", options.workspace, "--clearenv");
  for (const [key, value] of Object.entries(options.env)) {
    args.push("--setenv", key, value);
  }
  args.push("--", executable, ...programArgs);
  return args;
}

export { buildBwrapArgs };
