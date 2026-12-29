import { existsSync, lstatSync, realpathSync } from "node:fs";
import { normalizeAbsolutePath } from "../confinement.port.ts";

const PRIVATE_TMP_PREFIX = "/private/tmp/";
const PRIVATE_TMP_ROOT = "/private/tmp";
const PRIVATE_PREFIX_LENGTH: number = "/private".length;

function addDarwinTmpAliases(expanded: Set<string>, path: string): void {
  if (path.startsWith("/tmp/") || path === "/tmp") {
    expanded.add(`/private${path}`);
  }
  if (path.startsWith(PRIVATE_TMP_PREFIX) || path === PRIVATE_TMP_ROOT) {
    expanded.add(path.slice(PRIVATE_PREFIX_LENGTH));
  }
  if (path.startsWith("/var/") || path === "/var") {
    expanded.add(`/private${path}`);
  }
}

function addLinkedShortInbox(expanded: Set<string>, candidateLink: string): void {
  if (
    lstatSync(candidateLink, { throwIfNoEntry: false })?.isSymbolicLink() === true &&
    existsSync(candidateLink)
  ) {
    const resolved = realpathSync(candidateLink);
    expanded.add(resolved);
    addDarwinTmpAliases(expanded, resolved);
  }
}

function addExistingPathVariants(expanded: Set<string>, normalized: string): void {
  if (!existsSync(normalized)) {
    return;
  }
  // Darwin cannot resolve a Unix socket through Bun's realpath implementation.
  if (lstatSync(normalized).isSocket()) {
    const split = normalized.lastIndexOf("/");
    const parent = realpathSync(normalized.slice(0, split + 1));
    expanded.add(normalizeAbsolutePath(parent + normalized.slice(split)));
    return;
  }
  expanded.add(realpathSync(normalized));
  addLinkedShortInbox(expanded, `${normalized}/inbox/.target`);
  addLinkedShortInbox(expanded, `${normalized}/inbox`);
}

function expandPathVariants(paths: readonly string[]): readonly string[] {
  const expanded = new Set<string>();
  for (const raw of paths) {
    const normalized = normalizeAbsolutePath(raw);
    expanded.add(normalized);
    addExistingPathVariants(expanded, normalized);
    addDarwinTmpAliases(expanded, normalized);
  }
  return [...expanded];
}

export { expandPathVariants };
