import { existsSync, lstatSync, realpathSync } from "node:fs";
import { normalizeAbsolutePath } from "../confinement.port.ts";

function expandPathVariants(paths: readonly string[]): readonly string[] {
  const expanded = new Set<string>();
  for (const raw of paths) {
    const normalized = normalizeAbsolutePath(raw);
    expanded.add(normalized);
    if (existsSync(normalized)) {
      // Darwin cannot resolve a Unix socket through Bun's realpath implementation.
      if (lstatSync(normalized).isSocket()) {
        const split = normalized.lastIndexOf("/");
        const parent = realpathSync(normalized.slice(0, split + 1));
        expanded.add(normalizeAbsolutePath(parent + normalized.slice(split)));
      } else {
        expanded.add(realpathSync(normalized));
      }
    }
    if (normalized.startsWith("/tmp/") || normalized === "/tmp") {
      expanded.add(`/private${normalized}`);
    }
    if (normalized.startsWith("/var/") || normalized === "/var") {
      expanded.add(`/private${normalized}`);
    }
  }
  return [...expanded];
}

export { expandPathVariants };
