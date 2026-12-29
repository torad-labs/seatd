// The copy the public export writes, made from git's objects alone. A fresh temporary index is filled from the
// repository's staged entries and takes `git add --update` into an object store of its own, with the repository's as
// an alternate, so nothing is written into the repository's git store but git's refreshed mtime on a loose object it
// finds there. Then `git checkout-index` writes the copy from that index: every byte and link target comes from git's
// objects, so a folder swapped for a link after staging reads nothing outside the tree, and every name is written as
// git holds its bytes. No attribute or filter in the tree applies, so the copy holds each blob as it is.
//
// A name is kept as git's bytes end to end: read NUL-separated, keyed by its bytes, and written by git. Its key holds
// one character per byte, the byte's own value (keyOf), so it gives back the very bytes (nameOf) and no two names that
// differ in a byte, a byte order mark or an invalid UTF-8 sequence become one. Every rule, an exclusion, a marker or an
// allowance, is compared with the name's text instead (textOf): its bytes read as UTF-8, a byte that is none as U+FFFD.
import { keyOf, textOf } from "./export-names.ts";
import { Refusal } from "./export-rules.ts";

/** Left out of every copy, whatever the markers file says: each is matched as a name and as a folder. */
const ALWAYS_EXCLUDED: readonly string[] = [".docs", ".gitleaksignore"];
/** The heading of the .gitignore block naming local tool folders, which the copy leaves out up to the blank line. */
const GITIGNORE_PRIVATE = "# Local agent, planning and tool state; never part of the source.";
const SUBMODULE_MODE = "160000";
const LINE_FEED = 0x0a;
const TAB = 0x09;
const TRAILING_SLASHES = /\/+$/u;
/**
 * The attributes source the copy is written with: git's empty tree, which `hash-object -t tree` names without writing,
 * so no .gitattributes in the tree applies.
 */
const ATTRIBUTES_FROM_NOTHING = ["hash-object", "-t", "tree", "--stdin"] as const;
/**
 * What every git run is told, so it writes no split or shared index, no index without its hash, no fsmonitor or
 * untracked cache, runs no gc or maintenance, and writes each file as its blob holds it.
 */
const ISOLATED: readonly string[] = [
  "-c",
  "core.splitIndex=false",
  "-c",
  "index.skipHash=false",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.symlinks=true",
];

/** One entry of the index: its mode, its object, its name as git's bytes, and those bytes read as `path`. */
interface Entry {
  readonly mode: string;
  readonly object: string;
  readonly name: Uint8Array;
  /** `keyOf(name)`: a key that keeps every byte apart and gives them back. Its text is `textOf(path)`. */
  readonly path: string;
}

/** An entry with what the copy holds for it: a file's bytes, or a link's target. */
interface Copied {
  readonly entry: Entry;
  readonly bytes: Uint8Array;
}

/** One run of a program: what it is called in a refusal, where it runs, and what it reads. */
interface Step {
  readonly step: string;
  readonly cwd: string;
  readonly log: string;
  readonly input?: Uint8Array;
  readonly env?: Readonly<Record<string, string>>;
}

/** Where a git run runs and what it reads: `git` names the step itself. */
type Place = Omit<Step, "step">;

/** Starts `command`, or a refusal naming `step` when it cannot start, as when the program is not on PATH. */
function started(
  command: readonly string[],
  { step, cwd, env }: Step,
): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  try {
    return Bun.spawn([...command], {
      cwd,
      env: { ...Bun.env, ...env },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (failure) {
    throw new Refusal(`${step} could not start`, { cause: failure });
  }
}

const BROKEN_PIPE_CODES: ReadonlySet<unknown> = new Set(["EPIPE", "ECONNRESET", "ERR_STREAM_DESTROYED"]);

async function writeInput(stdin: Bun.FileSink, input: Uint8Array | undefined): Promise<unknown> {
  try {
    await stdin.write(input ?? new Uint8Array(0));
    await stdin.end();
  } catch (failure) {
    if (!(failure instanceof Error && "code" in failure && BROKEN_PIPE_CODES.has(failure.code))) {
      return failure;
    }
  }
}

/**
 * Runs `command` and gives its output, or a refusal that names the step and its exit and nothing else. What it says on
 * its error output can repeat a path or a value it read, so it is never printed: it goes to the log folder, which is in
 * the work folder the export removes when it ends.
 */
async function ran(command: readonly string[], options: Step): Promise<Uint8Array> {
  const { step, log, input } = options;
  const child = started(command, options);
  const [stdinFailure, out, said, exit] = await Promise.all([
    writeInput(child.stdin, input),
    new Response(child.stdout).bytes(),
    new Response(child.stderr).bytes(),
    child.exited,
  ]);
  if (said.length > 0) {
    await Bun.write(`${log}/${crypto.randomUUID()}.log`, said);
  }
  if (exit !== 0) {
    throw new Refusal(`${step} failed (exit ${exit})`);
  }
  if (stdinFailure !== undefined) {
    throw new Refusal(`${step} could not receive its input`, { cause: stdinFailure });
  }
  return out;
}

/** A git run in the tree at `root`, isolated from the repository's own index and store when `env` names a store. */
async function git(args: readonly string[], place: Place): Promise<Uint8Array> {
  return await ran(["git", ...ISOLATED, ...args], { ...place, step: `git ${args[0] ?? ""}` });
}

/** The NUL-separated records in `bytes`, each kept as its bytes. */
function nulRecords(bytes: Uint8Array): Uint8Array[] {
  const records: Uint8Array[] = [];
  let start = 0;
  for (let at = bytes.indexOf(0, start); at !== -1; at = bytes.indexOf(0, start)) {
    if (at > start) {
      records.push(bytes.subarray(start, at));
    }
    start = at + 1;
  }
  if (start < bytes.length) {
    records.push(bytes.subarray(start));
  }
  return records;
}

/** An index record, `<mode> <object> <stage>\t<path>`, as an entry; a refusal for an unmerged path or a submodule. */
function entryOf(record: Uint8Array): Entry {
  const tab = record.indexOf(TAB);
  const [mode = "", object = "", stage = ""] = new TextDecoder().decode(record.subarray(0, tab)).split(" ");
  if (stage !== "0") {
    throw new Refusal("the index holds an unmerged path; finish the merge first");
  }
  if (mode === SUBMODULE_MODE) {
    throw new Refusal("the index holds a submodule, and the copy holds files only");
  }
  const name = record.slice(tab + 1);
  return { mode, object, name, path: keyOf(name) };
}

/** Whether `path` is `excluded` itself, a link or a file of that name among them, or lies in a folder of that name. */
function isUnder(path: string, excluded: string): boolean {
  const name = excluded.replace(TRAILING_SLASHES, "");
  return path === name || path.startsWith(`${name}/`);
}

/** The objects of `entries`, read in one `git cat-file --batch`. */
async function objectsOf(entries: readonly Entry[], place: Place): Promise<Copied[]> {
  const input = new TextEncoder().encode(entries.map((entry) => `${entry.object}\n`).join(""));
  const out = await git(["cat-file", "--batch"], { ...place, input });
  const decoder = new TextDecoder();
  let at = 0;
  return entries.map((entry) => {
    const end = out.indexOf(LINE_FEED, at);
    const [, type, size] = decoder.decode(out.subarray(at, end)).split(" ");
    if (type !== "blob" || size === undefined) {
      throw new Refusal("git gave an object that is not a file's");
    }
    const start = end + 1;
    at = start + Number(size) + 1;
    return { entry, bytes: out.slice(start, start + Number(size)) };
  });
}

/** `text` of a .gitignore without the block naming local tool folders, up to and with its blank line. */
function publicGitignore(text: string): string {
  const kept: string[] = [];
  let isDropping = false;
  for (const line of text.split("\n")) {
    if (line === GITIGNORE_PRIVATE) {
      isDropping = true;
    } else if (isDropping && line === "") {
      isDropping = false;
    } else if (!isDropping) {
      kept.push(line);
    }
  }
  return kept.join("\n");
}

/** The index records of `entries`, as `git update-index -z --index-info` reads them. */
function indexInfo(entries: readonly Entry[]): Uint8Array {
  const records = entries.flatMap((entry) => [
    ...new TextEncoder().encode(`${entry.mode} ${entry.object}\t`),
    ...entry.name,
    0,
  ]);
  return Uint8Array.from(records);
}

/**
 * The entries the copy holds in a fresh index under `work`, filled from the repository's staged entries and by
 * `git add --update` from the working tree, with every object it writes in `work`'s own store: every tracked entry but
 * those the tree's ignore rules ignore, those always excluded, and those `excludes` names, compared as names.
 */
async function keptEntries(
  root: string,
  { work, log, excludes }: { work: string; log: string; excludes: readonly string[] },
): Promise<{ entries: Entry[]; env: Readonly<Record<string, string>> }> {
  const plain = { cwd: root, log };
  const objects = new TextDecoder()
    .decode(await git(["rev-parse", "--path-format=absolute", "--git-path", "objects"], plain))
    .trim();
  const staged = await git(["ls-files", "--stage", "-z"], plain);
  await ran(["mkdir", "--", `${work}/objects`], { step: "mkdir", cwd: work, log });
  const env = Object.fromEntries([
    ["GIT_INDEX_FILE", `${work}/index`],
    ["GIT_OBJECT_DIRECTORY", `${work}/objects`],
    ["GIT_ALTERNATE_OBJECT_DIRECTORIES", objects],
  ]);
  const isolated = { ...plain, env };
  await git(["update-index", "-z", "--index-info"], { ...isolated, input: staged });
  await git(["add", "--update", "--", ":/"], isolated);
  const listed = nulRecords(await git(["ls-files", "--stage", "-z"], isolated)).map(entryOf);
  const ignored = new Set(
    nulRecords(await git(["ls-files", "-z", "--cached", "--ignored", "--exclude-standard"], isolated)).map(
      (name) => keyOf(name),
    ),
  );
  const left = [...ALWAYS_EXCLUDED, ...excludes];
  const kept = listed.filter(
    (entry) => !(ignored.has(entry.path) || left.some((excluded) => isUnder(textOf(entry.path), excluded))),
  );
  // The index holds the kept entries alone, so checkout-index writes nothing else.
  await ran(["rm", "-f", "--", `${work}/index`], { step: "rm", cwd: work, log });
  await git(["update-index", "-z", "--index-info"], { ...isolated, input: indexInfo(kept) });
  return { entries: kept, env };
}

/**
 * A refusal when a file the copy would hold has the bytes of the markers file, whatever its name: a hard link to it or
 * a copy of it elsewhere in the tree would publish every marker. Its object id is git's hash of those bytes, which
 * `hash-object` gives without writing them anywhere.
 */
async function markersElsewhere(
  entries: readonly Entry[],
  { markers, place }: { markers: Uint8Array; place: Place },
): Promise<void> {
  const id = new TextDecoder()
    .decode(await git(["hash-object", "--no-filters", "--stdin"], { ...place, input: markers }))
    .trim();
  if (entries.some((entry) => entry.object === id)) {
    throw new Refusal(
      "a file the copy would hold has the markers file's content; it is private and is never exported",
    );
  }
}

/**
 * Writes the copy of the tree at `root` into `out` and gives what it holds: every kept entry, with its bytes as git
 * has them. A `.gitignore` drops its private block.
 */
async function copied(
  root: string,
  {
    out,
    work,
    excludes,
    markers,
  }: { out: string; work: string; excludes: readonly string[]; markers: Uint8Array },
): Promise<Copied[]> {
  const log = `${work}/log`;
  await ran(["mkdir", "--", log], { step: "mkdir", cwd: work, log: work });
  const { entries, env } = await keptEntries(root, { work, log, excludes });
  const plain = { cwd: root, log, env };
  const emptyTree = new TextDecoder().decode(await git(ATTRIBUTES_FROM_NOTHING, plain)).trim();
  const place = {
    ...plain,
    env: Object.fromEntries([...Object.entries(env), ["GIT_ATTR_SOURCE", emptyTree]]),
  };
  await markersElsewhere(entries, { markers, place });
  await git(["checkout-index", "--all", "--force", `--prefix=${out}/`], place);
  const held = await objectsOf(entries, place);
  const gitignore = held.find(({ entry }) => entry.path === ".gitignore" && entry.mode !== "120000");
  if (gitignore === undefined) {
    return held;
  }
  const text = publicGitignore(new TextDecoder().decode(gitignore.bytes));
  const bytes = new TextEncoder().encode(text);
  await Bun.write(`${out}/.gitignore`, bytes);
  return held.map((each) => {
    if (each === gitignore) {
      return { entry: each.entry, bytes };
    }
    return each;
  });
}

export { type Copied, copied, git, ran };
