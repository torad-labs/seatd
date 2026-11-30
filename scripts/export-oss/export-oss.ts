// The public export of the git tree it runs in, which scripts/export-oss.sh starts:
//   bun scripts/export-oss/export-oss.ts [--markers FILE] <folder>
// It writes the copy into a new or empty folder, then checks it, and pushes, tags and publishes nothing.
//
// The copy is made from git's objects alone (export-copy.ts), by a temporary index and object store with the
// repository's as an alternate: no file in the repository's git store is created, removed or changed, and the one
// trace is the mtime git refreshes on a loose object or a split index's shared file it reads. The copy leaves out every
// path the markers file's `exclude` lines name, .docs, .gitleaksignore, and every tracked file the tree's ignore rules
// ignore, each matched as a name and as a folder, so a link of that name is left out too. It refuses a tree where any
// file it would hold has the markers file's content. Its .gitignore drops the block that names local tool folders.
//
// Then it checks the copy, and prints one line per path and class a check flags, `HIT\t<class>\t<path>`, sorted:
//   - gitleaks, over the copy, the bytes and every decoded view of every file and link under names of their own, and
//     the list of its paths, each text given to it in overlapping pieces it reads whole (export-credentials.ts);
//     its class is gitleaks:<rule>, and a credential in a path is reported under that path, found by its line in
//     the list; a finding no path can be told for is reported under <unattributed>, and then every path is redacted;
//   - the marker sweep (export-findings.ts): home paths, home slugs, mailboxes and hosts by shape
//     (export-allowlist.ts), and the people, hosts and internal tools the markers file names, in every view of every
//     file (export-views.ts says what it decodes and what it does not), in every path, and in every link's target;
//   - a link that, followed through the copy's own links, leaves its top, reaches nothing it holds, or loops, is of
//     class symlink; a file holding a NUL is of class binary, for a person to look at. A neutral image or UTF-16 file
//     is binary too; the tree holds none today.
// Every path printed passes through one function: as git quotes it, or, when it holds a marker, a shape or a
// credential anywhere, as <redacted:class:hash>, the hash the first 12 hex digits of the SHA-256 of its bytes. No
// line prints what matched, the folder given, TMPDIR, or what a tool it ran said: a step that fails prints its name
// and exit, and the tool's own words go to a log in the work folder, which is removed when the export ends.
//
// A home folded into a folder name is ambiguous where its account holds a dash: `-Users-user-private-x` is a home
// of `user` in the folder `private-x`, or of `user-private` in `x`. The sweep reads the shortest account, so a
// stand-in account before a dash passes. That is inherent in the folding, and the sweep cannot tell them apart.
//
// The sweep is a backstop, not a proof that the copy is fit to publish: what is published is what the owner approves by
// reading the exact export.
//
// The markers file is .docs/oss-export-markers.txt unless --markers names another. It must name at least one
// `exclude` path, and when it is in the tree it must be under .docs/, which is never exported. Each line is a rule:
//   <class> <words>                   a word or phrase, matched whole and in any case
//   <class> /<regex>/                 a regex, matched as written: (?i:...) matches its group in any case
//   allow <class> <glob> /<regex>/    a use of a class's markers that may be published: a hit wholly inside a match
//                                     of the regex, in a file the glob matches
//   exclude <path>                    a path the copy leaves out, as a name and as a folder
// Blank lines and lines starting with # say nothing.
//
// Exit: 0 when the copy is clean; 1 when it has hits, and the folder is kept to be looked at; 2 on a usage or tool
// error, and nothing it wrote is kept.
import { copied, git, ran } from "./export-copy.ts";
import { credentialHits } from "./export-credentials.ts";
import { markerHits, reportOf } from "./export-findings.ts";
import { Refusal, type Rules, rulesOf } from "./export-rules.ts";

const CLEAN = 0;
const FOUND = 1;
const FAILED = 2;
type Exit = typeof CLEAN | typeof FOUND | typeof FAILED;

const USAGE = "usage: scripts/export-oss.sh [--markers FILE] <folder>";
const DEFAULT_MARKERS = ".docs/oss-export-markers.txt";
/** The one folder of the tree a markers file may lie in, since the copy never holds it. */
const PRIVATE_FOLDER = ".docs/";
/** The programs the export runs, each looked for before it starts anything. */
const PROGRAMS: readonly string[] = ["git", "gitleaks", "realpath", "test", "find", "mkdir", "rm", "mktemp"];
const TRAILING_LINE_FEED = /\n$/u;

/** The arguments of one run. */
interface Request {
  readonly folder: string;
  readonly markers: string | undefined;
}

/** The folder the copy is written in, by its real path, and whether this run made it. */
interface Target {
  readonly out: string;
  readonly isMade: boolean;
}

function requestOf(argv: readonly string[]): Request {
  let markers: string | undefined;
  const folders: string[] = [];
  for (let at = 0; at < argv.length; at += 1) {
    const argument = argv[at] ?? "";
    if (argument === "--markers") {
      markers = argv[at + 1];
      at += 1;
      if (markers === undefined) {
        throw new Refusal(USAGE);
      }
    } else if (argument.startsWith("-") || argument === "") {
      throw new Refusal(USAGE);
    } else {
      folders.push(argument);
    }
  }
  const [folder] = folders;
  if (folders.length !== 1 || folder === undefined) {
    throw new Refusal(USAGE);
  }
  return { folder, markers };
}

/** A refusal naming the first program the export runs that is not on PATH. */
function programsFound(): void {
  const missing = PROGRAMS.find((program) => Bun.which(program) === null);
  if (missing !== undefined) {
    throw new Refusal(`${missing} is not on PATH; the copy is not made or checked without it`);
  }
}

/** Whether `test` says `flag` of `path`: -e for anything, -L for a link, -d for a folder, -f for a file. */
async function isTrue(flag: string, path: string): Promise<boolean> {
  return (await Bun.spawn(["test", flag, path], { stdout: "ignore", stderr: "ignore" }).exited) === 0;
}

/** The real path of `path`, every link followed, or undefined when nothing is there. */
async function realPathOf(path: string): Promise<string | undefined> {
  if (!((await isTrue("-e", path)) || (await isTrue("-L", path)))) {
    return undefined;
  }
  const child = Bun.spawn(["realpath", "--", path], { stdout: "pipe", stderr: "ignore" });
  const [out, exit] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (exit !== 0) {
    return undefined;
  }
  return out.replace(TRAILING_LINE_FEED, "");
}

/** Whether the folder at `path` holds anything, by `find`, so a name made of line feeds counts too. */
async function isEmptyFolder(path: string): Promise<boolean> {
  const child = Bun.spawn(["find", path, "-mindepth", "1", "-print", "-quit"], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const [out, exit] = await Promise.all([new Response(child.stdout).bytes(), child.exited]);
  if (exit !== 0) {
    throw new Refusal("the folder given cannot be read");
  }
  return out.length === 0;
}

/** The folder given, made when it is not there; a refusal, which never names it, when it cannot be used. */
async function targetOf(folder: string, log: string): Promise<Target> {
  const there = await realPathOf(folder);
  if (there === undefined) {
    await ran(["mkdir", "-p", "--", folder], { step: "making the folder given", cwd: process.cwd(), log });
    const made = await realPathOf(folder);
    if (made === undefined) {
      throw new Refusal("the folder given could not be made");
    }
    return { out: made, isMade: true };
  }
  if ((await isTrue("-L", folder)) || !(await isTrue("-d", folder))) {
    throw new Refusal("the folder given is not a folder");
  }
  if (!(await isEmptyFolder(there))) {
    throw new Refusal("the folder given is not empty; give a new folder or an empty one");
  }
  return { out: there, isMade: false };
}

/** Runs a cleanup `command`, reporting a failure by its kind alone so nothing private is printed. */
async function quietly(command: readonly string[]): Promise<void> {
  try {
    await Bun.spawn([...command], { stdout: "ignore", stderr: "ignore" }).exited;
  } catch (failure) {
    // A cleanup that cannot run leaves what it would have removed; report its kind alone so no path leaks.
    console.error(`export-oss: cleanup failed (${kindOf(failure)})`);
  }
}

/** Removes what the export wrote: the folder when it made it, else what it put in the empty folder given. */
async function removed({ out, isMade }: Target): Promise<void> {
  if (isMade) {
    await quietly(["rm", "-rf", "--", out]);
  } else {
    await quietly(["find", out, "-mindepth", "1", "-delete"]);
  }
}

/** The markers file's real path, bytes and rules; a refusal when it is missing, or in the tree outside .docs/. */
async function markersOf(
  root: string,
  given: string | undefined,
): Promise<{ path: string; bytes: Uint8Array; rules: Rules }> {
  const path = await realPathOf(given ?? `${root}/${DEFAULT_MARKERS}`);
  if (path === undefined || !(await isTrue("-f", path))) {
    throw new Refusal("no markers file there; it names the people, hosts and tools to look for");
  }
  if (path.startsWith(`${root}/`) && !path.startsWith(`${root}/${PRIVATE_FOLDER}`)) {
    throw new Refusal(`the markers file is in the tree outside ${PRIVATE_FOLDER}, so the copy could hold it`);
  }
  const bytes = await Bun.file(path).bytes();
  return { path, bytes, rules: rulesOf(new TextDecoder().decode(bytes)) };
}

/** Writes the copy of the tree it runs in into the folder `request` names, and gives the report of its checks. */
async function exported(request: Request, work: string): Promise<string[]> {
  const top = await git(["rev-parse", "--show-toplevel"], { step: "git", cwd: process.cwd(), log: work });
  const root = await realPathOf(new TextDecoder().decode(top).trim());
  if (root === undefined) {
    throw new Refusal("run it inside the git tree to export");
  }
  const markers = await markersOf(root, request.markers);
  const target = await targetOf(request.folder, work);
  try {
    const held = await copied(root, {
      out: target.out,
      work,
      excludes: markers.rules.excludes,
      markers: markers.bytes,
    });
    console.error(`export-oss: copied ${held.length} tracked files`);
    const hits = [
      ...markerHits(held, markers.rules),
      ...(await credentialHits(target.out, { copied: held, work })),
    ];
    return reportOf(hits, markers.rules);
  } catch (failure) {
    await removed(target);
    throw failure;
  }
}

/** The work folder, made by mktemp under TMPDIR (or /tmp when TMPDIR is not set), and never named in what it prints. */
async function workFolder(): Promise<string> {
  const parent = Bun.env.TMPDIR ?? "/tmp";
  const child = Bun.spawn(["mktemp", "-d", `${parent}/export-oss.XXXXXXXX`], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const [out, exit] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (exit !== 0) {
    throw new Refusal(`no temporary folder could be made in TMPDIR (mktemp exit ${exit})`);
  }
  return out.replace(TRAILING_LINE_FEED, "");
}

/** What an error this program did not foresee is, by its kind alone, never its message, which can hold a value. */
function kindOf(failure: unknown): string {
  if (failure instanceof Error) {
    return failure.name;
  }
  return "unknown";
}

async function main(argv: readonly string[]): Promise<Exit> {
  let work: string | undefined;
  try {
    const request = requestOf(argv);
    programsFound();
    work = await workFolder();
    const lines = await exported(request, work);
    for (const line of lines) {
      console.log(line);
    }
    if (lines.length > 1) {
      console.error("export-oss: the copy has hits; it is kept to be looked at");
      return FOUND;
    }
    return CLEAN;
  } catch (failure) {
    // A refusal's words are this program's own and name no path given; anything else is said by its kind alone.
    if (failure instanceof Refusal) {
      console.error(`export-oss: ${failure.message}`);
    } else {
      console.error(`export-oss: the export failed (${kindOf(failure)})`);
    }
    return FAILED;
  } finally {
    if (work !== undefined) {
      await quietly(["rm", "-rf", "--", work]);
    }
  }
}

process.exitCode = await main(Bun.argv.slice(2));
