import { err, ok, type Result } from "./protocol-result.ts";
import { SEATD_VARIABLE } from "./seatd-variables.ts";
import { codeOf, messageOf } from "./thrown-error.ts";
import {
  describeVariableConflict,
  type Environment,
  readVariable,
  type VariableConflict,
  type VariableNames,
} from "./variable-names.ts";

/** The folder under the home that older daemons used, kept wherever one has run. */
const LEGACY_ROOT_NAME = ".torad";
/** The root's folder inside the state home. */
const STATE_ROOT_NAME = "seatd";
/** The XDG Base Directory specification's state home, when `XDG_STATE_HOME` does not name one. */
const DEFAULT_STATE_HOME = ".local/state";
/** One or more slashes at the end of a path. */
const TRAILING_SLASHES = /\/+$/u;

/** The path without its trailing slashes, and `/` itself as the empty string, so a name can follow it. */
function withoutTrailingSlashes(path: string): string {
  return path.replace(TRAILING_SLASHES, "");
}

/** The variable that names the root, under its seatd name and its old one. */
const ROOT_VARIABLE: VariableNames = SEATD_VARIABLE.root;

/** The files a daemon keeps in its root, by the names every reader uses. */
const ROOT_FILE: Readonly<{
  socket: "seatd.sock";
  database: "seatd.db";
  hostToken: "host.token";
  harnessProfiles: "harness-profiles.json";
}> = Object.freeze({
  socket: "seatd.sock",
  database: "seatd.db",
  hostToken: "host.token",
  harnessProfiles: "harness-profiles.json",
});

/** A file in a root folder, the root of the filesystem included. */
function pathInRoot(root: string, name: string): string {
  if (root.endsWith("/")) {
    return `${root}${name}`;
  }
  return `${root}/${name}`;
}

/**
 * Where the root is, or the one question that decides it. `named` is a root a variable gave. `default`
 * is one of the two defaults: the legacy root when its proof is a regular file, the standard one when
 * nothing is there. A reader answers by looking at `legacyProof` with its own I/O.
 */
type RootChoice = { readonly kind: "named"; readonly root: string } | DefaultRoots;

/** The two default roots, between which the legacy root's host token decides. */
interface DefaultRoots {
  readonly kind: "default";
  /** `$HOME/.torad/host.token`, which every daemon writes at its start and none removes. */
  readonly legacyProof: string;
  readonly legacyRoot: string;
  readonly standardRoot: string;
}

/**
 * What a reader found at `legacyProof`: a regular file, through a link if it is one; nothing a root is proved by; or
 * a path it could not look at, with the system's reason.
 */
type ProofFinding =
  | { readonly kind: "file" }
  | { readonly kind: "none" }
  | { readonly kind: "unreadable"; readonly reason: string };

/** Why the rule cannot say where the root is, before any file is looked at. */
type RootRefusal =
  | { readonly kind: "conflict"; readonly conflict: VariableConflict }
  | { readonly kind: "relativeRoot"; readonly name: string; readonly value: string }
  | { readonly kind: "noHome" }
  | { readonly kind: "relativeHome"; readonly value: string }
  | { readonly kind: "unreadableProof"; readonly path: string; readonly reason: string };

/** Reads and validates the explicit environment override without evaluating the fallback. */
function chooseNamedRoot(env: Environment): Result<string | undefined, RootRefusal> {
  const named = readVariable(env, ROOT_VARIABLE);
  if (!named.ok) {
    return err({ kind: "conflict", conflict: named.error });
  }
  if (named.value === undefined) {
    return ok(undefined);
  }
  const { name, value } = named.value;
  if (value.startsWith("/")) {
    return ok(value);
  }
  return err({ kind: "relativeRoot", name, value });
}

/** Places the two fallback roots when no explicit or installed client root was selected. */
function chooseDefaultRoots(env: Environment): Result<DefaultRoots, RootRefusal> {
  const home = env.HOME?.trim();
  if (home === undefined || home === "") {
    return err({ kind: "noHome" });
  }
  if (!home.startsWith("/")) {
    return err({ kind: "relativeHome", value: home });
  }
  const homeBase = withoutTrailingSlashes(home);
  const legacyRoot = `${homeBase}/${LEGACY_ROOT_NAME}`;
  // A relative XDG_STATE_HOME is invalid by the specification, which says to ignore it.
  const stateHome = env.XDG_STATE_HOME?.trim();
  let stateBase = `${homeBase}/${DEFAULT_STATE_HOME}`;
  if (stateHome?.startsWith("/")) {
    stateBase = withoutTrailingSlashes(stateHome);
  }
  return ok({
    kind: "default",
    legacyProof: pathInRoot(legacyRoot, ROOT_FILE.hostToken),
    legacyRoot,
    standardRoot: `${stateBase}/${STATE_ROOT_NAME}`,
  });
}

/**
 * The root rule for the daemon: an explicit environment root, else the legacy root if it has a host token,
 * else the standard state root.
 */
function chooseRoot(env: Environment): Result<RootChoice, RootRefusal> {
  const named = chooseNamedRoot(env);
  if (!named.ok) {
    return named;
  }
  if (named.value !== undefined) {
    return ok({ kind: "named", root: named.value });
  }
  return chooseDefaultRoots(env);
}

/**
 * What a failed look at the proof says, by the error's code: a missing file, or a path that runs
 * through something that is not a folder, is no proof. Anything else, such as a folder that cannot
 * be searched, leaves the question open.
 */
function findingOfLookFailure(lookError: unknown): Exclude<ProofFinding, { readonly kind: "file" }> {
  const code = codeOf(lookError);
  if (code === "ENOENT" || code === "ENOTDIR") {
    return { kind: "none" };
  }
  return { kind: "unreadable", reason: messageOf(lookError) };
}

/** The default root, once the proof has been looked at; an open question is refused, never guessed. */
function settleRoot(roots: DefaultRoots, finding: ProofFinding): Result<string, RootRefusal> {
  switch (finding.kind) {
    case "file":
      return ok(roots.legacyRoot);
    case "none":
      return ok(roots.standardRoot);
    case "unreadable":
      return err({ kind: "unreadableProof", path: roots.legacyProof, reason: finding.reason });
    default: {
      const unreachable: never = finding;
      throw new Error(`a proof finding this build does not know: ${JSON.stringify(unreachable)}`);
    }
  }
}

/** One line on why the root cannot be placed. A path is printed, a value under a conflict never is. */
function describeRootRefusal(refusal: RootRefusal): string {
  switch (refusal.kind) {
    case "conflict":
      return describeVariableConflict(refusal.conflict);
    case "relativeRoot":
      return `${refusal.name} must be an absolute path (got '${refusal.value}')`;
    case "noHome":
      return `the daemon root cannot be placed: ${ROOT_VARIABLE.current} and HOME are both unset`;
    case "relativeHome":
      return `the daemon root cannot be placed: HOME must be an absolute path (got '${refusal.value}')`;
    case "unreadableProof":
      return `the daemon root cannot be placed: ${refusal.path} cannot be looked at (${refusal.reason})`;
    default: {
      const unreachable: never = refusal;
      throw new Error(`a root refusal this build does not know: ${JSON.stringify(unreachable)}`);
    }
  }
}

export type { DefaultRoots, ProofFinding, RootChoice, RootRefusal };
export {
  chooseDefaultRoots,
  chooseNamedRoot,
  chooseRoot,
  describeRootRefusal,
  findingOfLookFailure,
  pathInRoot,
  ROOT_FILE,
  ROOT_VARIABLE,
  settleRoot,
};
