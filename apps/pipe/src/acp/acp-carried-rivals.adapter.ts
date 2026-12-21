import {
  listWitnessCandidatesSync,
  readRowSync,
  witnessDirStateSync,
} from "../adapters/host-files/launch-carry-files.adapter.ts";
import {
  NOT_A_DIRECTORY,
  placeStatSync,
  privateFolderRefusalSync,
} from "../adapters/host-files/private-record.adapter.ts";
import type { Runtime } from "./acp-carried-folders.adapter.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import { namedBy } from "./acp-carried-names.policy.ts";
import { ownerIn } from "./acp-carried-reads.adapter.ts";
import type { FolderOwner } from "./acp-carried-records.policy.ts";
import { emptyRootWhy } from "./acp-carried-rivals.policy.ts";
import { describeError } from "./acp-error.policy.ts";

/*
 * Whether a row this translator holds is the one row of its id, asked of the folders it does not hold
 * (`acp-carried-held.adapter.ts`). The folders held are not all the folders there are: one whose owner record could
 * not be read was never taken over, one another process holds was never this translator's to take, and one may have
 * been made since. Before anything is done through a row, or its record removed, every such folder is asked about the
 * row's id, whole, in the turn that acts. A row is the one row of its id only when each was asked and none lays claim
 * to it.
 *
 * A folder is left out of that only on proof that it is another session's: its owner record reads, and names a
 * session this translator neither runs nor was started to go on with. A folder that says nothing readable of whose
 * it is leaves nothing out: what lies under the row's id in it is a claim on the row, and when that cannot be read
 * either, whether it lays claim to the row is not known.
 *
 * Only what could record a row is asked. A name under a root that is not a folder's is never listed; and a file, a
 * link or a socket under a folder's name records nothing, since no translator makes its folder as one or reads
 * through one. A record on its way into place is no record either: a row is read by its own name. So what a writer
 * that ended early left, or anything else that strayed under a root, keeps no row from being acted on. What does is a
 * real directory under a folder's name that is not this user's own and private, or whose rows cannot be read: it is
 * named in the log by its path from its root, so that it can be put right.
 *
 * A recovery root is asked the same way. What is at a root's name and is no directory, or is another user's, is
 * refused by every writer of this build, so no row is under it: it is passed over, and said once with its path
 * (`acp-carried-rivals.policy.ts`). A directory of this user's own that cannot be listed may hold what this user
 * wrote earlier: it leaves every row unknown, and is named whole.
 *
 * What is found is kept for as long as the translator runs. A claim makes the row nobody's (`Runtime.disputed`), as
 * a second folder held does. A folder that could not be asked leaves the row unproven (`doubted`): a later asking
 * that finds nothing proves nothing of what an earlier one could not read. Nothing here is written to any folder.
 */

/** The sessions each translator was started to go on with, by their ids (`noteAsked`). */
const askedIds = new WeakMap<Runtime, Set<string>>();

/** A take-over was begun for `asked`: a folder of a session it names may hold a row of this translator's session. */
function noteAsked(runtime: Runtime, asked: AskedSession): void {
  const ids = askedIds.get(runtime) ?? new Set<string>();
  askedIds.set(runtime, ids);
  for (const id of [asked.resumeId, asked.succeeds]) {
    if (id !== undefined) {
      ids.add(id);
    }
  }
}

/**
 * Whether a folder is proven to be another session's: its owner names a session, this translator knows its own, and
 * the two differ, as does every session this translator was started to go on with. Anything less proves nothing.
 */
function isAnothers(runtime: Runtime, owner: FolderOwner): boolean {
  const theirs = namedBy(owner.session.id);
  const mine = namedBy(runtime.options.session.id);
  if (theirs === undefined || mine === undefined) {
    return false;
  }
  return theirs !== mine && askedIds.get(runtime)?.has(theirs) !== true;
}

/**
 * What the folders this translator does not hold say of a row id it holds a row under: none of them lays claim to
 * it; one does, by anything it holds under that id; or it is not known, because one of them could not be asked.
 */
type Rival =
  | { readonly kind: "none" }
  | { readonly kind: "claimed" }
  | { readonly kind: "unknown"; readonly why: string };

const NO_RIVAL: Rival = { kind: "none" };

/** A folder's path from the recovery root it is under, which is its own name: what a log says of it. */
function nameOf(dir: string): string {
  return dir.slice(dir.lastIndexOf("/") + 1);
}

/** What one name under a recovery root says of a row id. Whose the folder is, is asked only when it matters. */
function rivalIn(runtime: Runtime, dir: string, rowId: string): Rival {
  const refusal = privateFolderRefusalSync(dir);
  if (refusal === "absent" || refusal === NOT_A_DIRECTORY) {
    // Nothing is there, or what is there is a file, a link or a socket: it is no folder, and records no row.
    return NO_RIVAL;
  }
  if (refusal !== undefined) {
    return { kind: "unknown", why: `${nameOf(dir)} is a folder that is not this user's own and private` };
  }
  const read = readRowSync(dir, rowId);
  if (read.kind === "absent") {
    return NO_RIVAL;
  }
  const owner = ownerIn(dir, runtime.options);
  if (owner.kind === "owner" && isAnothers(runtime, owner.owner)) {
    return NO_RIVAL;
  }
  if (read.kind === "record" || witnessDirStateSync(`${dir}/rows`) === "private") {
    // Something lies under the row's id, read or not: that is a claim on it, whoever the folder is of.
    return { kind: "claimed" };
  }
  const name = nameOf(dir);
  return {
    kind: "unknown",
    why: `${name}/rows could not be read, and ${name}/owner.json does not show the folder to be another session's`,
  };
}

/** The recovery roots found to hold no row, by their paths: each is said once for as long as the translator runs. */
const passedOver = new WeakMap<Runtime, Set<string>>();

/**
 * Whether a recovery root that could not be listed holds no row for certain: what is at its name is no directory, or
 * is another user's (`acp-carried-rivals.policy.ts`). Such a root is passed over, and said once with its path.
 */
function isEmptyRoot(runtime: Runtime, root: string): boolean {
  const stat = placeStatSync(root);
  if (stat === "absent" || stat === "unread") {
    // Nothing is there now, or what is there could not be looked at: neither shows that it holds nothing.
    return false;
  }
  const why = emptyRootWhy(stat, stat.self);
  if (why === undefined) {
    return false;
  }
  const said = passedOver.get(runtime) ?? new Set<string>();
  passedOver.set(runtime, said);
  if (!said.has(root)) {
    said.add(root);
    runtime.options.log(
      `seatd-pipe: a recovery root is not asked for carried rows, since no row can be recorded under it (${why}): ${root}`,
    );
  }
  return true;
}

/** The answer of more weight of two: a claim, before what is not known, before none. */
function weightier(one: Rival, other: Rival): Rival {
  if (one.kind === "claimed" || other.kind === "none") {
    return one;
  }
  return other;
}

/** What the folders under one recovery root that this translator does not hold say of a row id. */
function rivalUnder(runtime: Runtime, root: string, rowId: string): Rival {
  const listed = listWitnessCandidatesSync(root);
  let found: Rival = NO_RIVAL;
  if (!(listed.isComplete || isEmptyRoot(runtime, root))) {
    // A root has no path from itself to be named by: it is named whole.
    found = { kind: "unknown", why: `${root} could not be listed` };
  }
  for (const dir of listed.dirs.filter((candidate) => !runtime.leases.has(candidate))) {
    found = weightier(found, rivalIn(runtime, dir, rowId));
    if (found.kind === "claimed") {
      return found;
    }
  }
  return found;
}

/**
 * Whether any folder this translator does not hold lays claim to `rowId`, asked of every one of them now, whole and
 * in one turn: for a caller that acts on the answer before anything else happens. A claim found ends the asking. A
 * root of this user's own that could not be listed and a folder that could not be asked each leave it unknown.
 */
function rivalOn(runtime: Runtime, rowId: string): Rival {
  let found: Rival = NO_RIVAL;
  try {
    const roots = runtime.roots.map((place) => place.lookup).filter((root) => root !== undefined);
    for (const root of roots) {
      found = weightier(found, rivalUnder(runtime, root, rowId));
      if (found.kind === "claimed") {
        return found;
      }
    }
  } catch (error: unknown) {
    return { kind: "unknown", why: `the runtime folders could not be searched (${describeError(error)})` };
  }
  return found;
}

/**
 * The rows, by id, that some folder this translator does not hold could once not be asked about: each stays one
 * nothing is done through, for as long as the translator runs.
 */
const doubted = new WeakMap<Runtime, Set<string>>();

function isDoubted(runtime: Runtime, rowId: string): boolean {
  return doubted.get(runtime)?.has(rowId) === true;
}

/**
 * Why nothing may be done through a row that is the one of its id in the folders held, by what every other folder
 * says of the id now; nothing when none lays claim to it and each could be asked. What is found is kept: a claim
 * makes the row nobody's, and a folder that could not be asked leaves it unproven, both for good.
 */
function rivalWhy(runtime: Runtime, rowId: string): "ambiguous" | "unverified" | undefined {
  const rival = rivalOn(runtime, rowId);
  if (rival.kind === "claimed") {
    runtime.disputed.add(rowId);
    return "ambiguous";
  }
  if (rival.kind === "none") {
    return undefined;
  }
  const rows = doubted.get(runtime) ?? new Set<string>();
  doubted.set(runtime, rows);
  if (!rows.has(rowId)) {
    rows.add(rowId);
    runtime.options.log(
      `seatd-pipe: a carried row is not known to be the one row of its id (${rival.why}); nothing is done through it (task=${rowId})`,
    );
  }
  return "unverified";
}

/** Settles once no take-over is under way: every folder an earlier translator left was looked at. It never fails. */
function discovered(runtime: Runtime): Promise<void> {
  if (runtime.takingNow === 0) {
    return Promise.resolve();
  }
  return runtime.taking.then((): Promise<void> => discovered(runtime));
}

export { discovered, isDoubted, noteAsked, rivalWhy };
