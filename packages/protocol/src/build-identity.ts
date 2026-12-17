/*
 * Which build a seatd program is, said the same way by every program and passed between every pair that must match.
 *
 * `scripts/build.ts` writes one identity into every program a build compiles, as the `SEATD_BUILD` define: the release
 * version, the commit and whether the tree had changes beyond it, and an id that build alone has. The Bun is not
 * written: a compiled program runs on the Bun that compiled it, so it is read at run time and is never wrong. A program
 * run from source has no build, and says so.
 *
 * An install replaces files, not running programs, so two programs that must be one build can be two: the daemon a
 * restart missed, the holder that keeps its build on purpose, a launcher started before the install. The holder's
 * welcome names its build, the daemon answers its own and its holder's through the `builds` verb (verb-builds.ts), never
 * in the hello every existing client reads, and a program another starts is told its starter's
 * (`starterBuildEntry`), so either end can name the other's build and the two can be compared (`compareBuilds`).
 */
import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { SEATD_VARIABLE } from "./seatd-variables.ts";

/** The define `scripts/build.ts` gives every program it compiles: the JSON text of the build, less its Bun. */
declare const SEATD_BUILD: string | undefined;

/** A program a build compiled. */
interface BuiltIdentity {
  readonly kind: "built";
  /** The release version it was built as: apps/cli/package.json's. */
  readonly version: string;
  /** The full commit it was compiled from, or null where the tree had no git; `shortCommit` is how it is shown. */
  readonly commit: string | null;
  /** Whether the tree had changes the commit does not hold, or null where git could not say. */
  readonly dirty: boolean | null;
  /** The Bun it runs on, which a compiled program carries from its build. */
  readonly bun: string;
  /** This build's own id: every program one build compiled has it, and no other build does. */
  readonly id: string;
}

/** A program run from its source, which no build made: what runs is whatever the tree holds now. */
interface SourceIdentity {
  readonly kind: "source";
  readonly bun: string;
}

/** Which build a program is. */
type BuildIdentity = BuiltIdentity | SourceIdentity;

/** How two programs' builds compare: one build, two, or no build to compare because one runs from source. */
type BuildComparison =
  | { readonly kind: "same" }
  | { readonly kind: "source" }
  | { readonly kind: "different"; readonly differences: readonly string[] };

const BUILT_KEYS = ["version", "commit", "dirty", "bun"] as const;

function textOrNull(value: JsonValue | undefined): string | null | undefined {
  if (value === null || typeof value === "string") {
    return value;
  }
  return undefined;
}

function flagOrNull(value: JsonValue | undefined): boolean | null | undefined {
  if (value === null || typeof value === "boolean") {
    return value;
  }
  return undefined;
}

function builtOf(shape: JsonObject, bun: string): BuildIdentity | undefined {
  const { version, id } = shape;
  const commit = textOrNull(shape.commit);
  const dirty = flagOrNull(shape.dirty);
  if (typeof version !== "string" || typeof id !== "string" || commit === undefined || dirty === undefined) {
    return undefined;
  }
  return { kind: "built", version, commit, dirty, bun, id };
}

/**
 * The build a peer named, as its welcome, its `builds` reply or its starter's variable carries it, or undefined when
 * it is not a build identity: a peer built before them carries none, and one this build cannot read is not guessed at.
 */
function readBuildIdentity(value: JsonValue | undefined): BuildIdentity | undefined {
  if (!isJsonObjectValue(value)) {
    return undefined;
  }
  const { kind, bun } = value;
  if (typeof bun !== "string") {
    return undefined;
  }
  if (kind === "source") {
    return { kind: "source", bun };
  }
  if (kind === "built") {
    return builtOf(value, bun);
  }
  return undefined;
}

/** The build this program is: the one its build wrote in, on the Bun it runs on (`Bun.version`, given by the caller). */
function ownBuildIdentity(bun: string): BuildIdentity {
  if (typeof SEATD_BUILD !== "string") {
    return { kind: "source", bun };
  }
  const written: JsonValue = JSON.parse(SEATD_BUILD);
  let read: BuildIdentity | undefined;
  if (isJsonObjectValue(written)) {
    read = readBuildIdentity({ ...written, kind: "built", bun });
  }
  if (read === undefined) {
    throw new Error(`this program's build identity is not one: ${SEATD_BUILD}`);
  }
  return read;
}

/** The identity as a handshake carries it. */
function buildIdentityWire(identity: BuildIdentity): JsonObject {
  if (identity.kind === "source") {
    return { kind: "source", bun: identity.bun };
  }
  const { version, commit, dirty, bun, id } = identity;
  return { kind: "built", version, commit, dirty, bun, id };
}

/**
 * Whether two programs are one build. The same id is one build. Two builds of one commit with no changes, on one Bun
 * and of one version, are one program too, as the full and the slim archive of a release are. Anything else is two,
 * with the fields that differ, or `build` when only the build tells them apart (two builds of a changed tree).
 */
function compareBuilds(left: BuildIdentity, right: BuildIdentity): BuildComparison {
  if (left.kind === "source" || right.kind === "source") {
    return { kind: "source" };
  }
  if (left.id === right.id) {
    return { kind: "same" };
  }
  const differences = BUILT_KEYS.filter((key) => left[key] !== right[key]);
  if (differences.length > 0) {
    return { kind: "different", differences };
  }
  if (left.commit !== null && left.dirty === false && right.dirty === false) {
    return { kind: "same" };
  }
  return { kind: "different", differences: ["build"] };
}

/** How many characters of a commit are shown: the abbreviation every display of one uses. */
const SHORT_COMMIT_LENGTH = 7;

/** A commit as it is shown. Builds compare whole commits; this is for display alone. */
function shortCommit(commit: string): string {
  return commit.slice(0, SHORT_COMMIT_LENGTH);
}

/** The identity in words, as `--version` and doctor print it: `0.2.0 (a054e54, Bun 1.4.5, build 3f9c2a1b04de)`. */
function describeBuild(identity: BuildIdentity): string {
  if (identity.kind === "source") {
    return `from source (Bun ${identity.bun})`;
  }
  let commit = "no commit";
  if (identity.commit !== null) {
    commit = shortCommit(identity.commit);
  }
  if (identity.dirty === true) {
    commit = `${commit} with uncommitted changes`;
  }
  return `${identity.version} (${commit}, Bun ${identity.bun}, build ${identity.id})`;
}

/** A peer's build in words: a peer built before handshakes named a build, and so another build than this, names none. */
function describePeerBuild(identity: BuildIdentity | null | undefined): string {
  if (identity === null || identity === undefined) {
    return "an older build, which names none";
  }
  return describeBuild(identity);
}

/** What every seatd program takes, as its one argument, to say which build it is. */
const VERSION_FLAG = "--version";

/** Whether a program's arguments ask only which build it is. */
function isVersionAsked(words: readonly string[]): boolean {
  return words.length === 1 && words[0] === VERSION_FLAG;
}

/**
 * What a program's `--version` prints: the release version alone on the first line, as scripts read it, then the
 * build in words. A program run from source prints its manifest's version, or only the second line where it has none.
 */
function versionText(identity: BuildIdentity, manifestVersion: string | undefined): string {
  if (identity.kind === "built") {
    return `${identity.version}\n${describeBuild(identity)}\n`;
  }
  if (manifestVersion === undefined) {
    return `${describeBuild(identity)}\n`;
  }
  return `${manifestVersion}\n${describeBuild(identity)}\n`;
}

/**
 * The entry a seatd program of build `own` sets in the environment of each program it starts
 * (`SEATD_VARIABLE.starterBuild`): its own build. A program of seatd that another starts once (a translator its
 * launcher starts, the daemon's seat reader) compares it with its own, since an install replaces the file a running program will start next, not the program. A variable, not an
 * argument: a program of a build that knows nothing of it ignores it, where an argument it does not know is refused.
 * Each seatd program that starts another sets it again, so it names the nearest seatd program above.
 */
function starterBuildEntry(own: BuildIdentity): readonly [string, string] {
  return [SEATD_VARIABLE.starterBuild.current, JSON.stringify(buildIdentityWire(own))];
}

/** The build the variable names, or undefined when it names none this build can read. */
function starterBuildOf(given: string | undefined): BuildIdentity | undefined {
  if (given === undefined) {
    return undefined;
  }
  try {
    return readBuildIdentity(JSON.parse(given));
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

/**
 * What `program`, of build `own`, says when the seatd program above it named another build in the variable (`given`):
 * one line naming both, or undefined when it is the same build, either runs from source, or none was named.
 */
function starterMismatch(input: {
  readonly program: string;
  readonly own: BuildIdentity;
  readonly given: string | undefined;
}): string | undefined {
  const starter = starterBuildOf(input.given);
  if (starter === undefined || compareBuilds(starter, input.own).kind !== "different") {
    return undefined;
  }
  return `${input.program} is ${describeBuild(input.own)}, and the seatd program that started it is ${describeBuild(starter)}: two builds of seatd run together, as when one was installed while the other ran`;
}

export type { BuildComparison, BuildIdentity, BuiltIdentity, SourceIdentity };
export {
  buildIdentityWire,
  compareBuilds,
  describeBuild,
  describePeerBuild,
  isVersionAsked,
  ownBuildIdentity,
  readBuildIdentity,
  shortCommit,
  starterBuildEntry,
  starterMismatch,
  versionText,
};
