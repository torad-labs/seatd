import { err, ok, type Result } from "./result.ts";
import { parseSeatName, type SeatName } from "./seat-name.ts";

declare const roleNameBrand: unique symbol;

const ROLE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u;
const RESERVED_ROLE_NAMES: ReadonlySet<string> = new Set(["host", "seat", "attach"]);

const SEAT_PREFIX = "seat:";
const ATTACH_PREFIX = "attach:";

function isRoleName(raw: string): raw is RoleName {
  return ROLE_NAME_PATTERN.test(raw) && !RESERVED_ROLE_NAMES.has(raw);
}

function parseAttach(body: string): Result<Principal, PrincipalFailure> {
  const boundary = body.indexOf(":");
  if (boundary < 0) {
    return err({ kind: "attachMalformed" });
  }
  const seat = parseSeatName(body.slice(0, boundary));
  const mintId = body.slice(boundary + 1);
  if (!seat.ok || mintId.length === 0 || mintId.includes(":")) {
    return err({ kind: "attachMalformed" });
  }
  return ok({ kind: "attach", seat: seat.value, mintId });
}

/**
 * A configured client role's name, such as `gym` or `orchestrator` (17-evaluation-layer.md section
 * 2). Only `parseRoleName` makes one.
 */
export type RoleName = string & { readonly [roleNameBrand]: "RoleName" };

export type RoleNameFailure =
  /** Not 1 to 32 characters of a lowercase letter, then lowercase letters, digits and `-`. */
  | { readonly kind: "malformed" }
  /** `host`, `seat` or `attach`, which already name a principal or begin one's spelling. */
  | { readonly kind: "reserved" };

/**
 * A role name: a lowercase letter, then up to 31 lowercase letters, digits and `-`, and never
 * `host`, `seat` or `attach`. That keeps the bare spelling apart from every other principal's, and
 * keeps `<root>/<role>.token` a plain file name.
 */
export function parseRoleName(raw: string): Result<RoleName, RoleNameFailure> {
  if (isRoleName(raw)) {
    return ok(raw);
  }
  if (!ROLE_NAME_PATTERN.test(raw)) {
    return err({ kind: "malformed" });
  }
  return err({ kind: "reserved" });
}

/**
 * Who a connection is, resolved from the token it presented (`server/auth/PrincipalGuard.kt:15-93`).
 * A configured role has the host's rights, and so has a seat principal, which is the seat process
 * itself (`hasHostRights`). An attach principal is a single-use capability minted for one seat,
 * named by its mint id, and it alone is held to that seat.
 */
export type Principal =
  | { readonly kind: "host" }
  | { readonly kind: "role"; readonly role: RoleName }
  | { readonly kind: "seat"; readonly seat: SeatName }
  | { readonly kind: "attach"; readonly seat: SeatName; readonly mintId: string };

/** The host and a configured role: the principals whose token the daemon publishes in a file of its own. */
export type ClientPrincipal = Extract<Principal, { readonly kind: "host" | "role" }>;

export type PrincipalFailure =
  | { readonly kind: "unknownPrincipal" }
  | { readonly kind: "seatNameInvalid" }
  | { readonly kind: "attachMalformed" };

/**
 * Reads a principal's spelling: `host`, a role's bare name, `seat:<name>` or
 * `attach:<seat>:<mintId>` (`server/auth/PrincipalGuard.kt:63-93`). A seat name must be canonical.
 * Any word a role could be named reads as that role; whether it is configured is the daemon's
 * business, since only a configured role is ever issued a token.
 */
export function parsePrincipal(raw: string): Result<Principal, PrincipalFailure> {
  if (raw === "host") {
    return ok({ kind: "host" });
  }
  if (raw.startsWith(ATTACH_PREFIX)) {
    return parseAttach(raw.slice(ATTACH_PREFIX.length));
  }
  if (raw.startsWith(SEAT_PREFIX)) {
    const seat = parseSeatName(raw.slice(SEAT_PREFIX.length));
    if (seat.ok) {
      return ok({ kind: "seat", seat: seat.value });
    }
    return err({ kind: "seatNameInvalid" });
  }
  const role = parseRoleName(raw);
  if (role.ok) {
    return ok({ kind: "role", role: role.value });
  }
  return err({ kind: "unknownPrincipal" });
}

/** The principal's wire and journal spelling, the inverse of `parsePrincipal`. */
export function formatPrincipal(principal: Principal): string {
  switch (principal.kind) {
    case "host":
      return principal.kind;
    case "role":
      return principal.role;
    case "seat":
      return `${SEAT_PREFIX}${principal.seat}`;
    case "attach":
      return `${ATTACH_PREFIX}${principal.seat}:${principal.mintId}`;
    default: {
      const unreachable: never = principal;
      throw new Error(`unreachable principal ${JSON.stringify(unreachable)}`);
    }
  }
}

/**
 * Whether a principal may do what the host may, on any seat: the host, every configured role and
 * every seat. Since November 11, 2026 seatd refuses a seat nothing: it is to work as
 * tmux does, so that one agent can drive another's seat. Until then a seat's token reached its own
 * seat only. An attach principal is the one kind that stays narrow. Each kind is named, so a kind
 * added later has no rights here until someone says which it has.
 */
export function hasHostRights(principal: Principal): boolean {
  switch (principal.kind) {
    case "host":
    case "role":
    case "seat":
      return true;
    case "attach":
      return false;
    default: {
      const unreachable: never = principal;
      throw new Error(`unreachable principal ${JSON.stringify(unreachable)}`);
    }
  }
}
