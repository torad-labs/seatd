import { err, ok, type Result } from "./result.ts";

declare const absolutePathBrand: unique symbol;

function isAbsolutePath(raw: string): raw is AbsolutePath {
  return raw.startsWith("/") && !raw.includes("\u0000");
}

/** A path that starts at `/`. Only `parseAbsolutePath` makes one. */
export type AbsolutePath = string & { readonly [absolutePathBrand]: "AbsolutePath" };

export type AbsolutePathFailure = { readonly kind: "notAbsolute" } | { readonly kind: "containsNul" };

/** Accepts a path that starts with `/` and holds no NUL byte, which no syscall can take. */
export function parseAbsolutePath(raw: string): Result<AbsolutePath, AbsolutePathFailure> {
  if (isAbsolutePath(raw)) {
    return ok(raw);
  }
  if (!raw.startsWith("/")) {
    return err({ kind: "notAbsolute" });
  }
  return err({ kind: "containsNul" });
}

/** The last segment of a path, or the whole of a bare name. */
export function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
