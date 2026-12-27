import { type ClientPrincipal, formatPrincipal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { ClientTokenRepository, ClientTokenWriteFailure } from "./client-token.repository.ts";

export interface ClientTokenRepositoryMemory extends ClientTokenRepository {
  /** The token the client's last accepted write stored, or undefined while none has been. */
  stored(client: ClientPrincipal): string | undefined;
  /** The clients whose files were written, in the order they were, one entry per write. */
  writtenOrder(): readonly string[];
  /**
   * Makes every later write fail this way, as a root that stopped accepting one would, or only the
   * named client's, as one file a stray folder sits on would.
   */
  refuseWrites(failure: ClientTokenWriteFailure, client?: ClientPrincipal): void;
}

/**
 * The client token files held in memory, for tests: a real implementation of the port with each
 * file replaced by one map entry. The `host-files` adapter is the production one (docs/architecture.md).
 */
export function createClientTokenRepositoryMemory(): ClientTokenRepositoryMemory {
  const written = new Map<string, string>();
  const order: string[] = [];
  let refusal: ClientTokenWriteFailure | undefined;
  const refusals = new Map<string, ClientTokenWriteFailure>();

  function write(client: ClientPrincipal, token: string): Result<void, ClientTokenWriteFailure> {
    const name = formatPrincipal(client);
    const failure = refusal ?? refusals.get(name);
    if (failure !== undefined) {
      return err(failure);
    }
    written.set(name, token);
    order.push(name);
    return ok();
  }

  function stored(client: ClientPrincipal): string | undefined {
    return written.get(formatPrincipal(client));
  }

  function writtenOrder(): readonly string[] {
    return [...order];
  }

  function refuseWrites(failure: ClientTokenWriteFailure, client?: ClientPrincipal): void {
    if (client === undefined) {
      refusal = failure;
      return;
    }
    refusals.set(formatPrincipal(client), failure);
  }

  return { write, stored, writtenOrder, refuseWrites };
}
