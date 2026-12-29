import { ownerNameOf } from "./git-files.policy.ts";
import type { WorkingFolder } from "./working-folder.service.ts";

/**
 * The name a seat is given: `<project>-<worktree>-<session>`, read the way the seat list groups seats, so a name
 * says where a seat works and which session runs in it, with no code in it (November 17, 2026). The
 * project is the repository's name, the worktree its branch, the session the harness session's name, which is the
 * program's until a person names the session (docs/architecture.md section 1). Every launcher names seats by this
 * rule, and the daemon renames a seat by it when a person renames its session.
 */

const UNSAFE = /[^a-z0-9_.]+/gu;
const EDGE_DASHES = /^-+|-+$/gu;
const TRAILING_DASHES = /-+$/u;
const PART_LENGTH = 40;
/** The most bytes the daemon lets a new seat's name take (docs/agent-integration.md section 5); a name here is ASCII. */
const NAME_LENGTH = 64;
/** The short commit a detached head shows: a code, which a name leaves out. */
const SHORT_COMMIT = /^[0-9a-f]{7}$/u;
const FIRST_COPY = 2;
const FALLBACK_NAME = "seat";

function partOf(raw: string): string {
  return fitted(raw.toLowerCase().replaceAll(UNSAFE, "-").replaceAll(EDGE_DASHES, ""), PART_LENGTH);
}

function lastOf(path: string, separator: string): string {
  return path.split(separator).findLast((part) => part.length > 0) ?? "";
}

/** A name, or one part of it, cut to the room it has, never ending in a dash its cut left. */
function fitted(name: string, room: number): string {
  if (name.length <= room) {
    return name;
  }
  return name.slice(0, room).replace(TRAILING_DASHES, "");
}

function projectOf(place: WorkingFolder, cwd: string): string {
  if (place.kind !== "repository") {
    return lastOf(cwd, "/");
  }
  let remote: string | undefined;
  if (place.origin !== undefined) {
    remote = ownerNameOf(place.origin);
  }
  return lastOf(remote ?? place.folder, "/");
}

function worktreeOf(place: WorkingFolder): string {
  if (place.kind !== "repository" || place.checkout === undefined || SHORT_COMMIT.test(place.checkout)) {
    return "";
  }
  return lastOf(place.checkout, "/");
}

/** Where a folder lies, as a name's first parts say it. */
interface NamePlace {
  readonly place: WorkingFolder;
  /** The folder the seat works in, whose own name is the project's outside a repository. */
  readonly cwd: string;
}

/** The parts a name is made of, cleaned, the ones that are empty or repeat an earlier part left out. */
function partsOf(raws: readonly string[]): readonly string[] {
  return [...new Set(raws.map(partOf).filter((part) => part.length > 0))];
}

/** `<project>-<worktree>`, each part cleaned as a name's are, a part that is empty or repeats left out. */
function seatPrefixOf(input: NamePlace): string {
  return partsOf([projectOf(input.place, input.cwd), worktreeOf(input.place)]).join("-");
}

/** A program's own name, the session part of a seat whose session no person has named: its file's name. */
function programNameOf(command: string): string {
  return lastOf(command, "/");
}

/**
 * `<project>-<worktree>-<session>`, each part lower-case letters, digits, `_` and `.`, other runs made `-`, a part
 * that is empty or repeats the one before left out. A session name that already starts with the seat's
 * `<project>-<worktree>-` is not given it twice, and the whole fits in the 64 bytes a seat's name may take.
 */
function seatNameFor(input: NamePlace & { readonly session: string }): string {
  const prefix = seatPrefixOf(input);
  const session = input.session.toLowerCase().replaceAll(UNSAFE, "-").replaceAll(EDGE_DASHES, "");
  if (prefix.length > 0 && (session === prefix || session.startsWith(`${prefix}-`))) {
    return fitted(session, NAME_LENGTH);
  }
  const parts = partsOf([projectOf(input.place, input.cwd), worktreeOf(input.place), input.session]);
  return fitted(parts.join("-"), NAME_LENGTH) || FALLBACK_NAME;
}

/**
 * The name itself while no seat holds it, then the name with -2, -3 and on: a count, never a code. The count
 * fits inside the length a seat's name may have, the name cut short to make room for it.
 */
function freeNameOf(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) {
    return name;
  }
  let copy = FIRST_COPY;
  const counted = (count: number): string => {
    const suffix = `-${count}`;
    return `${fitted(name, NAME_LENGTH - suffix.length)}${suffix}`;
  };
  while (taken.has(counted(copy))) {
    copy += 1;
  }
  return counted(copy);
}

export type { NamePlace };
export { freeNameOf, programNameOf, seatNameFor, seatPrefixOf };
