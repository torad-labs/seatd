import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { isPathWithin } from "@seatd/host/confinement.port";

const ISOLATED_WORKSPACE_MODE = 0o700;

function parentOf(path: string): string {
  const slash = path.lastIndexOf("/");
  if (slash <= 0) {
    return "/";
  }
  return path.slice(0, slash);
}

function resolveCanonical(candidate: string): string | undefined {
  if (!candidate.startsWith("/") || candidate.includes("\0")) {
    return undefined;
  }
  const tail: string[] = [];
  let probe = candidate;
  while (!existsSync(probe)) {
    const slash = probe.lastIndexOf("/");
    const leaf = probe.slice(slash + 1);
    if (leaf === "..") {
      return undefined;
    }
    if (leaf !== "" && leaf !== ".") {
      tail.unshift(leaf);
    }
    probe = parentOf(probe);
  }
  const base = realpathSync(probe);
  if (tail.length === 0) {
    return base;
  }
  if (base === "/") {
    return `/${tail.join("/")}`;
  }
  return `${base}/${tail.join("/")}`;
}

/**
 * Resolves `workspace` and `candidate` through `realpathSync` (handling symlinks and macOS `/tmp` -> `/private/tmp`),
 * returning the canonical target path only when it stays strictly inside `workspace`.
 */
function canonicalConfinedPath(workspace: string, candidate: string): string | undefined {
  if (!(workspace.startsWith("/") && existsSync(workspace))) {
    return undefined;
  }
  const canonicalTarget = resolveCanonical(candidate);
  if (canonicalTarget !== undefined && isPathWithin(canonicalTarget, realpathSync(workspace))) {
    return canonicalTarget;
  }
  return undefined;
}

function canonicalWorkspacePath(cwd: string): string {
  return resolveCanonical(cwd) ?? cwd;
}

function ensureDirectory(path: string): string {
  mkdirSync(path, { recursive: true, mode: ISOLATED_WORKSPACE_MODE });
  return canonicalWorkspacePath(path);
}

function hostHomeDir(): string {
  const home = process.env.HOME;
  if (home?.startsWith("/") && existsSync(home)) {
    return realpathSync(home);
  }
  throw new Error("confinement_invalid_spec: HOME must be set to an existing absolute directory");
}

function createScratchWorkspace(prefix = "seatd-confined-"): { readonly path: string; remove(): void } {
  const raw = mkdtempSync(`/tmp/${prefix}`);
  const path = realpathSync(raw);
  return {
    path,
    remove(): void {
      rmSync(raw, { recursive: true, force: true });
    },
  };
}

export {
  canonicalConfinedPath,
  canonicalWorkspacePath,
  createScratchWorkspace,
  ensureDirectory,
  hostHomeDir,
};
