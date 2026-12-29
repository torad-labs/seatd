import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { ProviderFileFacts, ProviderTrustSettings } from "./provider-trust.types.ts";

const HOME = "/home/u";

/** How many links a path is followed through before it is taken for a loop, as the kernel gives up. */
const MAX_LINK_HOPS = 40;

/**
 * A filesystem of known files, folders and symlinks, the edge the policy reads. A symlink names its
 * target, and a question about it is answered about the file it leads to, as `stat` and `realpath` do.
 */
function filesystem(paths: {
  files: readonly string[];
  dirs: readonly string[];
  links?: Readonly<Record<string, string>>;
}): ProviderFileFacts {
  const files = new Set(paths.files);
  const dirs = new Set(paths.dirs);
  const links = new Map(Object.entries(paths.links ?? {}));
  const followed = (path: string): string | undefined => {
    let current = path;
    for (let hop = 0; hop < MAX_LINK_HOPS; hop += 1) {
      const target = links.get(current);
      if (target === undefined) {
        if (files.has(current) || dirs.has(current)) {
          return current;
        }
        return undefined;
      }
      current = target;
    }
    return undefined;
  };
  const isFile = (path: AbsolutePath): boolean => {
    const real = followed(path);
    return real !== undefined && files.has(real);
  };
  return {
    isRegularFile: isFile,
    isExecutableFile: isFile,
    isDirectory: (path: AbsolutePath): boolean => {
      const real = followed(path);
      return real !== undefined && dirs.has(real);
    },
    realPathOf: (path: AbsolutePath): AbsolutePath | undefined => {
      const real = followed(path);
      if (real === undefined) {
        return undefined;
      }
      const parsed = parseAbsolutePath(real);
      if (parsed.ok) {
        return parsed.value;
      }
      return undefined;
    },
  };
}

export const defaults: ProviderTrustSettings = {
  execPolicy: "profiles",
  allowlist: ["claude", "codex"],
  localHarnessBasename: "openclaw",
  localHarnessOverride: undefined,
  providerBinDirOverride: undefined,
  daemonExecutableDir: undefined,
  homeDir: HOME,
};

export const hostFiles = filesystem({
  files: [
    "/usr/local/bin/claude",
    "/usr/bin/codex",
    "/bin/bash",
    "/usr/bin/zsh",
    "/usr/bin/python3",
    "/usr/bin/openclaw",
    "/opt/harness/openclaw",
    "/srv/providers/claude",
    "/home/u/.local/bin/claude",
    "/opt/seatd/claude",
    "/tmp/evil/bash",
    "/opt/homebrew/bin/aider",
    "/opt/homebrew/bin/zsh",
    "/opt/homebrew/bin/openclaw",
    "/usr/bin/dash",
    "/opt/shells/dash",
    "/opt/codex/codex-0.50.0",
  ],
  dirs: ["/srv/providers", "/home/u/.local/bin", "/opt/seatd", "/home/u/.bun/bin"],
  links: {
    "/bin/sh": "/usr/bin/dash",
    "/srv/providers/quill": "/bin/bash",
    "/srv/providers/Bash": "/srv/links/sh",
    "/srv/links/sh": "/opt/shells/dash",
    "/srv/providers/codex": "/opt/codex/codex-0.50.0",
    "/opt/linked/openclaw": "/usr/bin/zsh",
  },
});
