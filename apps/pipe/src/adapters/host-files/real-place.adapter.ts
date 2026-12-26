import { lstatSync, realpathSync, statSync } from "node:fs";

/*
 * The real place an absolute path names, for deciding a permission rule or a folder grant by where a call lands
 * (`acp-permission-rules.policy.ts`): symbolic links followed through the longest part of the path that exists, and
 * the part that does not yet exist kept as written. A path whose real place cannot be known is undefined, never a
 * guess: a link that points nowhere, a part that cannot be read, or a missing part that `..` would climb out of.
 */

const MISSING = new Set(["ENOENT", "ENOTDIR"]);
/** The root alone, which a missing tail is joined to without a second slash. */
const ROOT_ONLY = /^\/$/u;

function codeOf(error: unknown): string | undefined {
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

/** `path` followed if it exists; "missing" when nothing is there; undefined when it cannot be read. */
function existingRealOf(path: string): string | "missing" | undefined {
  try {
    return realpathSync(path);
  } catch (error: unknown) {
    const code = codeOf(error);
    if (code === undefined) {
      throw error;
    }
    if (!MISSING.has(code)) {
      return undefined;
    }
  }
  // Nothing to follow: either nothing is there, or a link that points nowhere, which a write would follow.
  try {
    lstatSync(path);
    return undefined;
  } catch (error: unknown) {
    const code = codeOf(error);
    if (code === undefined) {
      throw error;
    }
    if (!MISSING.has(code)) {
      return undefined;
    }
    return "missing";
  }
}

/** The real form of the absolute `path`, or undefined when it cannot be known. */
function realPlaceOf(path: string): string | undefined {
  if (!path.startsWith("/")) {
    return undefined;
  }
  const parts = path.split("/").filter((part) => part.length > 0 && part !== ".");
  if (parts.includes("..")) {
    return undefined;
  }
  const missing: string[] = [];
  for (let kept = parts.length; kept >= 0; kept -= 1) {
    const head = `/${parts.slice(0, kept).join("/")}`;
    const real = existingRealOf(head);
    if (real === undefined) {
      return undefined;
    }
    if (real !== "missing") {
      if (missing.length === 0) {
        return real;
      }
      return `${real.replace(ROOT_ONLY, "")}/${missing.join("/")}`;
    }
    missing.unshift(parts[kept - 1] ?? "");
  }
  return undefined;
}

/** The real place of the folder at the absolute `path`, or undefined when no folder can be reached there. */
function realFolderOf(path: string): string | undefined {
  if (!path.startsWith("/")) {
    return undefined;
  }
  const real = existingRealOf(path);
  if (real === undefined || real === "missing" || !statSync(real).isDirectory()) {
    return undefined;
  }
  return real;
}

export { realFolderOf, realPlaceOf };
