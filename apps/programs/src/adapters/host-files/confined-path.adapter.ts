import { existsSync, mkdirSync, realpathSync } from "node:fs";

const ISOLATED_WORKSPACE_MODE = 0o700;

function splitRelative(raw: string): string[] | undefined {
  const parts: string[] = [];
  for (const part of raw.split("/")) {
    if (part === "..") {
      return undefined;
    }
    if (part !== "" && part !== ".") {
      parts.push(part);
    }
  }
  return parts;
}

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
    const next = parentOf(probe);
    if (next === probe) {
      return undefined;
    }
    probe = next;
  }
  const base = realpathSync(probe);
  const safeTail = splitRelative(tail.join("/"));
  if (safeTail === undefined) {
    return undefined;
  }
  if (safeTail.length === 0) {
    return base;
  }
  if (base === "/") {
    return `/${safeTail.join("/")}`;
  }
  return `${base}/${safeTail.join("/")}`;
}

/**
 * Resolves `workspace` and `candidate` through `realpathSync` (handling symlinks and macOS `/tmp` -> `/private/tmp`),
 * returning the canonical target path only when it stays strictly inside `workspace`.
 */
function canonicalConfinedPath(workspace: string, candidate: string): string | undefined {
  if (!(workspace.startsWith("/") && existsSync(workspace))) {
    return undefined;
  }
  const canonicalRoot = realpathSync(workspace);
  const canonicalTarget = resolveCanonical(candidate);
  if (canonicalTarget === undefined) {
    return undefined;
  }
  if (canonicalTarget === canonicalRoot) {
    return canonicalTarget;
  }
  let prefix = `${canonicalRoot}/`;
  if (canonicalRoot === "/") {
    prefix = "/";
  }
  if (canonicalTarget.startsWith(prefix)) {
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

export { canonicalConfinedPath, canonicalWorkspacePath, ensureDirectory, hostHomeDir };
