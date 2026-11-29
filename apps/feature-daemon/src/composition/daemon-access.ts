import { createClientTokenRepository } from "#adapters/host-files/client-token.adapter.ts";
import {
  type AccessService,
  type AttachMintCommand,
  type AuthenticationFailure,
  createAccessService,
} from "#features/access/access.service.ts";
import type { MintedToken, MintRefusal } from "#features/access/attach-token.types.ts";
import type { AuthorizationDecision, AuthorizationRequest } from "#features/access/authorization.types.ts";
import { createTokenRepositoryMemory } from "#features/access/token.repository.memory.ts";
import type { SeatCredentials } from "#features/seats/seat-credentials.port.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { JournalRepository } from "#kernel/journal.repository.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { Principal } from "#kernel/principal.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ServerAccess } from "#server/feature-ports.port.ts";
import type { DaemonConfig } from "./daemon-config.ts";

type RevokedListener = (revoked: readonly Principal[]) => void;

/**
 * The delivery post for revocation. The server learns about invalidated principals as deliveries,
 * never as reads (feature-ports.port.ts): every path that retires a seat credential funnels its
 * principals through here, and the server's listeners hear them.
 */
export interface RevocationPost {
  deliver(revoked: readonly Principal[]): void;
  watch(listener: RevokedListener): () => void;
}

/** What access is built from: the daemon's config and the edges it reads and writes through. */
export interface DaemonAccessDeps {
  readonly config: DaemonConfig;
  readonly ids: IdSource;
  readonly journal: JournalRepository;
  readonly clock: Clock;
  readonly logger: Logger;
}

export function createDaemonAccess(deps: DaemonAccessDeps): AccessService {
  const { config, ids, journal, clock, logger } = deps;
  return createAccessService({
    tokens: createTokenRepositoryMemory(),
    clientTokens: createClientTokenRepository({ root: config.rootDir, ids }),
    roles: config.roles,
    journal,
    ids,
    clock,
    limits: config.attachTokenLimits,
    logger,
  });
}

export function createRevocationPost(): RevocationPost {
  const listeners = new Set<RevokedListener>();
  return {
    deliver: (revoked: readonly Principal[]): void => {
      if (revoked.length === 0) {
        return;
      }
      for (const listener of [...listeners]) {
        listener(revoked);
      }
    },
    watch: (listener: RevokedListener): (() => void) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * A seat's credentials, with revocation delivery wrapped around access: issuing retires the
 * prior token for the seat name, so a mint delivers the seat principal just as a revoke
 * delivers everyone access closed. The seat service revokes on every teardown and exit path,
 * so this one wrapper covers kills, natural exits and reissues.
 */
export function createSeatCredentials(access: AccessService, post: RevocationPost): SeatCredentials {
  return {
    mint: (seat: SeatName): string => {
      const token = access.mintSeatToken(seat);
      post.deliver([{ kind: "seat", seat }]);
      return token;
    },
    // The token is the one the seat's process already carries, so no connection holding it is retired.
    restore: (seat: SeatName, token: string): void => {
      access.restoreSeatToken(seat, token);
    },
    isFree: (seat: SeatName, token: string): boolean => access.isSeatTokenFree(seat, token),
    revoke: (seat: SeatName): void => {
      post.deliver(access.revokeSeat(seat));
    },
  };
}

/** Access as the server holds it: its own calls, and the revocations it hears through the post. */
export function createServerAccess(access: AccessService, post: RevocationPost): ServerAccess {
  return {
    authenticate: (token: string): Result<Principal, AuthenticationFailure> => access.authenticate(token),
    authorize: (request: AuthorizationRequest): AuthorizationDecision => access.authorize(request),
    authorizeExtension: (request: AuthorizationRequest): AuthorizationDecision =>
      access.authorizeExtension(request),
    identify: (token: string): SeatName | undefined => access.identify(token),
    mintAttachToken: (command: AttachMintCommand): Result<MintedToken, MintRefusal> =>
      access.mintAttachToken(command),
    revokeSeat: (seat: SeatName): readonly Principal[] => {
      const revoked = access.revokeSeat(seat);
      post.deliver(revoked);
      return revoked;
    },
    releaseSession: (principal: Principal): void => access.releaseSession(principal),
    watchRevoked: (listener: RevokedListener): (() => void) => post.watch(listener),
  };
}
