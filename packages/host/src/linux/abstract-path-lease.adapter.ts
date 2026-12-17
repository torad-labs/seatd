import type { HeldPathLease, PathLease, PathLeaseRefused } from "../path-lease.port.ts";
import { err, ok, type Result } from "../result.ts";
import { abstractNameOf, canonicalPathOf, holdNames, releaseNames, shownName } from "./abstract-names.ts";

/*
 * The one-holder-per-path lease over Linux's abstract unix sockets (`path-lease.port.ts`): one name, the prefix plus
 * the digest of the path's canonical form (`abstract-names.ts`). Holding the name is holding the lease, and the
 * kernel drops the name when its holder ends. Nothing is kept beside the path, so beginning a lease and taking one
 * are the same bind, and retiring one is releasing it: a path never leased, or one whose lease was retired, is taken
 * like any other, and what its taker finds there is the taker's to read.
 */

/** Which name a path's lease is held under: the prefix before the digest. */
interface AbstractPathLeaseNames {
  readonly prefix: string;
}

function acquire(names: AbstractPathLeaseNames, path: string): Result<HeldPathLease, PathLeaseRefused> {
  const canonical = canonicalPathOf(path);
  if (!canonical.ok) {
    return err({
      reason: "unreadable",
      detail: `the parent of ${path} cannot be canonicalized: ${canonical.error}`,
    });
  }
  const bound = holdNames([abstractNameOf(names.prefix, canonical.value)]);
  if (!bound.ok) {
    return err({
      reason: "held",
      detail: `another holder has the lease for ${path} under ${shownName(bound.error.name)}: ${bound.error.detail}`,
    });
  }
  const release = (): void => releaseNames(bound.value);
  return ok({ release, retire: release });
}

function createAbstractPathLease(names: AbstractPathLeaseNames): PathLease {
  return {
    begin: (path: string): Result<HeldPathLease, PathLeaseRefused> => acquire(names, path),
    take: (path: string): Result<HeldPathLease, PathLeaseRefused> => acquire(names, path),
  };
}

export type { AbstractPathLeaseNames };
export { createAbstractPathLease };
