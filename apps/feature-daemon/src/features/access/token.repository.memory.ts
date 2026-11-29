import { formatPrincipal, type Principal } from "#kernel/principal.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { TokenRepository } from "./token.repository.ts";

interface StoredGrant {
  readonly principal: Principal;
  readonly expiresAt: number | undefined;
}

/**
 * The live token store, kept in two maps as the legacy keeps it (`server/auth/Auth.kt:88-101`): the
 * token to its grant, and the principal to its one live token. Production runs this implementation,
 * because tokens never survive a restart (08-repositories-and-storage.md).
 */
export function createTokenRepositoryMemory(): TokenRepository {
  const grantsByToken = new Map<string, StoredGrant>();
  const tokensByPrincipal = new Map<string, string>();

  function drop(token: string, grant: StoredGrant): void {
    grantsByToken.delete(token);
    const name = formatPrincipal(grant.principal);
    // Only when it still points here: a reissue already moved the principal to its new token.
    if (tokensByPrincipal.get(name) === token) {
      tokensByPrincipal.delete(name);
    }
  }

  function issue(token: string, grant: StoredGrant): void {
    const name = formatPrincipal(grant.principal);
    const previous = tokensByPrincipal.get(name);
    if (previous !== undefined) {
      grantsByToken.delete(previous);
    }
    grantsByToken.set(token, { principal: grant.principal, expiresAt: grant.expiresAt });
    tokensByPrincipal.set(name, token);
  }

  function resolve(token: string): Principal | undefined {
    return grantsByToken.get(token)?.principal;
  }

  function consume(token: string): Principal | undefined {
    const grant = grantsByToken.get(token);
    if (grant === undefined || grant.expiresAt === undefined) {
      return;
    }
    drop(token, grant);
    return grant.principal;
  }

  function revokeSeat(seat: SeatName): readonly Principal[] {
    const revoked: Principal[] = [];
    for (const [token, grant] of grantsByToken) {
      const { principal } = grant;
      const isSeatBound =
        (principal.kind === "seat" || principal.kind === "attach") && principal.seat === seat;
      if (isSeatBound) {
        drop(token, grant);
        revoked.push(principal);
      }
    }
    return revoked;
  }

  return { issue, resolve, consume, revokeSeat };
}
