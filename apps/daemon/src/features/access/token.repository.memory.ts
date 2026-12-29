import { formatPrincipal, type Principal } from "#kernel/principal.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { TokenRepository } from "./token.repository.ts";

/**
 * The live token store, kept in two maps as the legacy keeps it (`server/auth/Auth.kt:88-101`): the
 * token to its principal, and the principal to its one live token. Production runs this implementation,
 * because tokens never survive a restart (docs/architecture.md).
 */
export function createTokenRepositoryMemory(): TokenRepository {
  const grantsByToken = new Map<string, Principal>();
  const tokensByPrincipal = new Map<string, string>();

  function drop(token: string, principal: Principal): void {
    grantsByToken.delete(token);
    const name = formatPrincipal(principal);
    // Only when it still points here: a reissue already moved the principal to its new token.
    if (tokensByPrincipal.get(name) === token) {
      tokensByPrincipal.delete(name);
    }
  }

  function issue(token: string, principal: Principal): void {
    const name = formatPrincipal(principal);
    const previous = tokensByPrincipal.get(name);
    if (previous !== undefined) {
      grantsByToken.delete(previous);
    }
    grantsByToken.set(token, principal);
    tokensByPrincipal.set(name, token);
  }

  function resolve(token: string): Principal | undefined {
    return grantsByToken.get(token);
  }

  function consume(token: string): Principal | undefined {
    const principal = grantsByToken.get(token);
    if (principal !== undefined) {
      drop(token, principal);
    }
    return principal;
  }

  function revokeSeat(seat: SeatName): readonly Principal[] {
    const revoked: Principal[] = [];
    for (const [token, principal] of grantsByToken) {
      const isSeatBound =
        (principal.kind === "seat" || principal.kind === "attach") && principal.seat === seat;
      if (isSeatBound) {
        drop(token, principal);
        revoked.push(principal);
      }
    }
    return revoked;
  }

  return { issue, resolve, consume, revokeSeat };
}
