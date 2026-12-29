import { err, ok, type Result } from "./result.ts";
import type { SeatName } from "./seat-name.ts";

declare const scopeNameBrand: unique symbol;

/**
 * Every seat scope carries this prefix, so the host's per-seat containment layers keep their grip on it. Only the
 * prefix is theirs to grep; the slug and the suffix are for the operator's eye (`pty/Lifecycle.kt:121-129`).
 */
const SCOPE_PREFIX = "seatd-spawn-";
const SCOPE_SUFFIX = ".scope";
const SCOPE_SLUG_MAX = 32;
/** What sets a scope's root tag apart from its slug and suffix, which never hold one (docs/agent-integration.md, section 10.2). */
const ROOT_TAG_MARK = "_";
const TRAILING_DASHES = /-+$/u;
const OUTSIDE_SLUG = /[^a-z0-9]+/gu;
const EDGE_DASHES = /^-+|-+$/gu;

/** Whether a unit name has the seat scope prefix and suffix and something between them. */
function isScopeName(unit: string): unit is ScopeName {
  return (
    unit.startsWith(SCOPE_PREFIX) &&
    unit.endsWith(SCOPE_SUFFIX) &&
    unit.length > SCOPE_PREFIX.length + SCOPE_SUFFIX.length
  );
}

/**
 * The slug the host's tooling reads: lower case, every run outside a-z0-9 one `-`, the ends trimmed, at most 32
 * characters. Not `systemd-escape`, whose `\x2d` ruins the prefix grep (`pty/Lifecycle.kt:143-156`).
 */
function slugOf(seat: SeatName): string {
  const slug = seat.toLowerCase().replace(OUTSIDE_SLUG, "-").replace(EDGE_DASHES, "");
  return slug.slice(0, SCOPE_SLUG_MAX).replace(TRAILING_DASHES, "");
}

/**
 * The id of a seat's scope, the containment its processes run in, `seatd-spawn-<slug>-<hex>.scope` on every platform
 * (`pty/Lifecycle.kt:126-167`).
 */
export type ScopeName = string & { readonly [scopeNameBrand]: "ScopeName" };

/**
 * The root a daemon's scopes name: its tag, and whether it is the default root, which every scope that names no root
 * is counted for, since every scope started before scopes named their root was the default root's daemon's.
 */
export interface ScopeRoot {
  readonly tag: string;
  readonly isDefault: boolean;
}

export interface ScopeNameFailure {
  readonly kind: "notSeatScope";
}

/** Accepts a unit name with the seat scope prefix and suffix and something between them. */
export function parseScopeName(unit: string): Result<ScopeName, ScopeNameFailure> {
  if (isScopeName(unit)) {
    return ok(unit);
  }
  return err({ kind: "notSeatScope" });
}

/**
 * A new scope's id, `seatd-spawn-<slug>-<hex>_<root tag>.scope`, without the slug only for a name with nothing
 * alphanumeric in it: the one grammar every containment names a seat's scope by. The tag names the root whose daemon
 * started the scope.
 */
export function scopeNameOf(
  seat: SeatName,
  names: { readonly suffix: string; readonly rootTag: string },
): ScopeName {
  const slug = slugOf(seat);
  let body = `${names.suffix}${ROOT_TAG_MARK}${names.rootTag}`;
  if (slug.length > 0) {
    body = `${slug}-${body}`;
  }
  const scope = `${SCOPE_PREFIX}${body}${SCOPE_SUFFIX}`;
  if (!isScopeName(scope)) {
    throw new Error(`not a seat scope's id: ${scope}`);
  }
  return scope;
}

/**
 * Whether a root's daemon counts the scope as its own: one its root started, by the tag in its name, or, for the
 * default root, one whose name has no tag.
 */
export function isScopeOfRoot(scope: ScopeName, root: ScopeRoot): boolean {
  const body = scope.slice(SCOPE_PREFIX.length, scope.length - SCOPE_SUFFIX.length);
  const mark = body.lastIndexOf(ROOT_TAG_MARK);
  if (mark < 0) {
    return root.isDefault;
  }
  return body.slice(mark + 1) === root.tag;
}

export { isScopeName, SCOPE_PREFIX, SCOPE_SUFFIX };
