import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { type ConfinementLaunchSpec, isPathWithin } from "../confinement.port.ts";
import { BROKER_FD_VARIABLE } from "../scope-variables.ts";

const SYSTEM_RO_BINDS = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/lib32"] as const;
const ETC_RO_BINDS = [
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/alternatives",
  "/etc/ssl",
  "/etc/ca-certificates",
] as const;
const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function appendSystemMounts(args: string[]): void {
  for (const mountPath of SYSTEM_RO_BINDS) {
    if (existsSync(mountPath)) {
      const stat = lstatSync(mountPath);
      if (stat.isSymbolicLink()) {
        args.push("--symlink", readlinkSync(mountPath), mountPath);
      } else {
        args.push("--ro-bind", mountPath, mountPath);
      }
    }
  }
  for (const etcPath of ETC_RO_BINDS) {
    if (existsSync(etcPath)) {
      args.push("--ro-bind", etcPath, etcPath);
    }
  }
}

function isUnderSystemTree(path: string): boolean {
  return SYSTEM_RO_BINDS.some((prefix) => isPathWithin(path, prefix));
}

function appendExecutableBind(args: string[], executable: string, denied: readonly string[]): void {
  let resolved = executable;
  if (!executable.startsWith("/")) {
    resolved = Bun.which(executable) ?? executable;
  }
  if (!(resolved.startsWith("/") && existsSync(resolved))) {
    return;
  }
  const real = realpathSync(resolved);
  for (const blocked of denied) {
    if (isPathWithin(resolved, blocked) || isPathWithin(real, blocked)) {
      throw new Error(`confinement_invalid_spec: executable lies inside denied path ${blocked}`);
    }
  }
  if (!isUnderSystemTree(real)) {
    args.push("--ro-bind", real, real);
  }
  if (resolved !== real && !isUnderSystemTree(resolved)) {
    args.push("--ro-bind", real, resolved);
  }
}

function buildSafeEnv(
  spec: ConfinementLaunchSpec,
  workspace: string,
  shouldAttachBroker: boolean,
): Record<string, string> {
  const entries: [string, string][] = [
    ["PATH", DEFAULT_PATH],
    ["HOME", workspace],
    ["TMPDIR", "/tmp"],
  ];
  if (spec.env !== undefined) {
    for (const [key, value] of Object.entries(spec.env)) {
      if (key !== BROKER_FD_VARIABLE) {
        entries.push([key, value]);
      }
    }
  }
  if (shouldAttachBroker) {
    entries.push([BROKER_FD_VARIABLE, "3"]);
  }
  return Object.fromEntries(entries);
}

function buildBwrapArgs(
  spec: ConfinementLaunchSpec,
  options: {
    readonly workspace: string;
    readonly scratchDir: string | undefined;
    readonly denied: readonly string[];
    readonly env: Readonly<Record<string, string>>;
  },
): string[] {
  const args: string[] = ["--unshare-all", "--die-with-parent", "--new-session", "--tmpfs", "/"];
  appendSystemMounts(args);
  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");
  args.push("--bind", options.workspace, options.workspace);
  if (options.scratchDir !== undefined) {
    args.push("--bind", options.scratchDir, options.scratchDir);
  }
  const [executable] = spec.argv;
  if (executable !== undefined) {
    appendExecutableBind(args, executable, options.denied);
  }
  args.push("--chdir", options.workspace, "--clearenv");
  for (const [key, value] of Object.entries(options.env)) {
    args.push("--setenv", key, value);
  }
  args.push("--", ...spec.argv);
  return args;
}

export { buildBwrapArgs, buildSafeEnv, DEFAULT_PATH, shellQuote };
