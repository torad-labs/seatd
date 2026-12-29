import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { pathInRoot } from "@seatd/protocol/root-folder";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { describeVariableConflict, readVariable } from "@seatd/protocol/variable-names";
import type { Environment } from "./cli-environment.types.ts";

/*
 * `seatd doctor`'s profiles check when no daemon answers it: the harness profiles read here, from the command's own
 * environment and the root's file. A running daemon judges them itself (`harnessProfilesCheck`), exactly as its
 * reload would and with its own environment; this reading stands in for it only while there is none to ask, as when
 * a daemon will not start. It holds what an operator gets wrong most: the file's shape, an executable that is no
 * name, a patch of a profile nothing declares, a pattern that does not compile, and a session file path that names
 * no session or leaves its folder. It knows only the names and executables of the built-in profiles, so the daemon remains
 * the judge of everything else (docs/harness-profiles.md section 3).
 */

type Fields = Readonly<Record<string, unknown>>;

interface ProfilesFile {
  readonly path: string;
  /** The file's text, or undefined when there is no file. */
  readonly text: string | undefined;
}

const HARNESS_PROFILES_FILE = "harness-profiles.json";
/**
 * The executables of the profiles seatd ships, by the name a file entry may patch each one by: its provider and its
 * executable's name, which are the same word.
 */
const BUILT_IN_EXECUTABLES: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  ["claude", "claude"],
  ["codex", "codex"],
  ["openclaw", { kind: "localHarness", basename: "openclaw" }],
  ["agy", "agy"],
]);
/** A provider's name, as the daemon reads it (`readName`): a plain name of at most 64 characters. */
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const EVERY_FOLDER = "*";
const PROVIDER_REFUSAL =
  "provider must be a plain name of at most 64 characters: letters, digits, '.', '_' and '-', starting with a letter or digit";
const PATTERN_KEYS: ReadonlySet<string> = new Set(["source", "flags"]);
const STRAY_SEGMENTS: ReadonlySet<string> = new Set(["", ".", ".."]);
const SESSION_PLACEHOLDER = "{session}";

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** Where the daemon reads its profiles file in `root`. */
function profilesFilePathIn(root: string): string {
  return pathInRoot(root, HARNESS_PROFILES_FILE);
}

function nameIn(value: unknown, at: string): Result<string, string> {
  if (typeof value !== "string" || value.trim().length === 0) {
    return err(`${at} must be a non-empty string`);
  }
  return ok(value.slice(value.lastIndexOf("/") + 1));
}

/** The name an executable is known by, or why it is none; undefined when the entry gives none. */
function executableNameOf(raw: unknown): Result<string | undefined, string> {
  if (raw === undefined) {
    return ok(undefined);
  }
  if (!isFields(raw)) {
    return nameIn(raw, "executable");
  }
  switch (raw.kind) {
    case "bareName":
      return nameIn(raw.name, "executable");
    case "localHarness":
      return nameIn(raw.basename, "executable.basename");
    case "loginShell":
      return nameIn(raw.fallback, "executable.fallback");
    default:
      return err("executable.kind must be 'bareName', 'loginShell' or 'localHarness'");
  }
}

function compiled(source: string, flags: string): Result<RegExp, string> {
  try {
    return ok(new RegExp(source, flags));
  } catch (error) {
    return err(messageOf(error));
  }
}

function compileError(pattern: Fields, at: string): string | undefined {
  const { source, flags } = pattern;
  let flagText = "";
  if (typeof flags === "string") {
    flagText = flags;
  }
  const regex = compiled(String(source), flagText);
  if (regex.ok) {
    return undefined;
  }
  return `${at} does not compile: ${regex.error}`;
}

function childAt(at: string, key: string): string {
  if (at.length === 0) {
    return key;
  }
  return `${at}.${key}`;
}

/** The first pattern (`{ source, flags }`) under `value` that does not compile, named by where it is. */
function patternError(value: unknown, at: string): string | undefined {
  if (Array.isArray(value)) {
    return value
      .map((element, index) => patternError(element, `${at}[${index}]`))
      .find((found) => found !== undefined);
  }
  if (!isFields(value)) {
    return undefined;
  }
  if (typeof value.source === "string" && Object.keys(value).every((key) => PATTERN_KEYS.has(key))) {
    return compileError(value, at);
  }
  return Object.entries(value)
    .map(([key, member]) => patternError(member, childAt(at, key)))
    .find((found) => found !== undefined);
}

/** Why a `sessionFiles` path names no session's file or leaves its folder, or undefined when it does neither. */
function sessionFilesError(transcripts: unknown): string | undefined {
  if (!isFields(transcripts) || transcripts.format !== "sessionFiles") {
    return undefined;
  }
  const { path } = transcripts;
  if (typeof path !== "string" || path.length === 0) {
    return "transcripts.path must be a non-empty string";
  }
  // A leading `/` is an absolute path's root, not an empty segment.
  const segments = path.split("/").slice(Number(path.startsWith("/")));
  if (segments.some((segment) => STRAY_SEGMENTS.has(segment)) || path.includes(EVERY_FOLDER)) {
    return "transcripts.path must not hold an empty, '.' or '..' segment, or '*'";
  }
  if (!(path.includes(SESSION_PLACEHOLDER) && path.endsWith(".jsonl"))) {
    return `transcripts.path must end with '.jsonl' and hold ${SESSION_PLACEHOLDER}`;
  }
  return undefined;
}

/** Whether a provider the entry gives is a name the daemon takes; an entry that gives none passes here. */
function isProviderTaken(provider: unknown): boolean {
  return provider === undefined || (typeof provider === "string" && PLAIN_NAME.test(provider));
}

/** The entry's executable over that of the profile it patches: an object merges field by field, as the daemon merges. */
function mergedExecutable(entry: Fields, known: ReadonlyMap<string, unknown>): unknown {
  const { provider, executable } = entry;
  if (!isFields(executable)) {
    return executable;
  }
  const patched = [provider, executable.name, executable.basename].find(
    (name): name is string => typeof name === "string" && known.has(name),
  );
  if (patched === undefined) {
    return executable;
  }
  const declared = known.get(patched);
  if (!isFields(declared)) {
    return executable;
  }
  return { ...declared, ...executable };
}

/** What an entry declares: the names later entries may patch its profile by, and its executable when it gives one. */
interface DeclaredEntry {
  readonly names: readonly string[];
  readonly executable: unknown;
}

/**
 * One entry judged against the profiles declared before it; what it declares, or why the daemon would refuse it. An
 * entry patches the profile it names by provider or by executable; any other declares a new profile, which needs both.
 */
function judgeEntry(entry: unknown, known: ReadonlyMap<string, unknown>): Result<DeclaredEntry, string> {
  if (!isFields(entry)) {
    return err("must be an object");
  }
  const merged = mergedExecutable(entry, known);
  const executable = executableNameOf(merged);
  if (!executable.ok) {
    return executable;
  }
  const { provider } = entry;
  if (!isProviderTaken(provider)) {
    return err(PROVIDER_REFUSAL);
  }
  const isPatch = [provider, executable.value].some((name) => typeof name === "string" && known.has(name));
  if (!isPatch && executable.value === undefined) {
    return err("has no executable and patches no profile declared before it");
  }
  if (!isPatch && provider === undefined) {
    return err("declares a new profile with no provider: name it with a provider");
  }
  const problem = sessionFilesError(entry.transcripts) ?? patternError(entry, "");
  if (problem !== undefined) {
    return err(problem);
  }
  const names = [provider, executable.value].filter((name): name is string => typeof name === "string");
  return ok({ names, executable: merged });
}

/** The entries of one source, each judged in turn, the profiles they declare added to `known` as they go. */
function judgeEntries(text: string, known: Map<string, unknown>): Result<number, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return err(`is not JSON: ${messageOf(error)}`);
  }
  if (!Array.isArray(parsed)) {
    return err("must be a JSON array of profiles");
  }
  for (const [index, entry] of parsed.entries()) {
    const declared = judgeEntry(entry, known);
    if (!declared.ok) {
      const label = (isFields(entry) && typeof entry.provider === "string" && entry.provider) || "?";
      return err(`profile ${index + 1} (${label}): ${declared.error}`);
    }
    const { names, executable } = declared.value;
    for (const name of names) {
      known.set(name, executable ?? known.get(name));
    }
  }
  return ok(parsed.length);
}

/** What the daemon would make of the profiles, as far as this reading tells: the detail of a pass, or a failure. */
function judgeProfiles(input: {
  readonly env: Environment;
  readonly file: ProfilesFile;
}): Result<string, string> {
  const variable = readVariable(input.env, SEATD_VARIABLE.harnessProfiles);
  if (!variable.ok) {
    return err(describeVariableConflict(variable.error));
  }
  const known = new Map(BUILT_IN_EXECUTABLES);
  let sources = "built-in profiles";
  if (variable.value !== undefined) {
    const declared = judgeEntries(variable.value.value, known);
    if (!declared.ok) {
      return err(`${variable.value.name} ${declared.error}`);
    }
    sources = `built-in profiles and ${variable.value.name}'s`;
  }
  if (input.file.text === undefined) {
    return ok(`${sources} (no harness-profiles.json)`);
  }
  const configured = judgeEntries(input.file.text, known);
  if (!configured.ok) {
    return err(`${input.file.path} ${configured.error}`);
  }
  return ok(`${sources}, and ${configured.value} configured profile(s) in ${input.file.path}`);
}

export type { ProfilesFile };
export { judgeProfiles, profilesFilePathIn };
