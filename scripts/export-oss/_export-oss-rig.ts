// What the export's tests share: a small git tree a test writes under /tmp, holding an invented person, host and
// tool that the tree's own private markers file names, and the export run over it.
//
// A machine may lack gitleaks. With EXPORT_OSS_WITHOUT_GITLEAKS=1 the export runs a stand-in gitleaks that finds
// nothing, and the test of what gitleaks finds expects that instead. No test skips, since the check fails a skip.
import { runToEnd, setUp, setUpGit, withTree } from "../_temp-tree.ts";
import type { Environment } from "../environment.ts";

const EXPORT = Bun.fileURLToPath(new URL("../export-oss.sh", import.meta.url));
const PRIVATE_MARKERS_FILE = Bun.file(new URL("../../.docs/oss-export-markers.txt", import.meta.url));
async function loadPrivateMarkers(): Promise<string | undefined> {
  if (await PRIVATE_MARKERS_FILE.exists()) {
    return await PRIVATE_MARKERS_FILE.text();
  }
  return undefined;
}
/** `.docs/oss-export-markers.txt` when this tree holds it, or `undefined` in a public export where `.docs/` was left out. */
const privateMarkers: string | undefined = await loadPrivateMarkers();
const CLEAN = 0;
const FOUND = 1;
const FAILED = 2;
const HELD_PATHS = "apps/pipe/, packages/pipe-plan/";
const isWithoutGitleaks = Bun.env.EXPORT_OSS_WITHOUT_GITLEAKS === "1";

const PERSON = "zephyrine";
const HOME = `/home/${PERSON}/projects/thing`;
const HOST = "quarrybox";
const TOOL = "glimmerdock";
/** No report may print one of these: each is part of a value the sweep finds. */
const MATCHED_TEXTS: readonly string[] = [PERSON, "quarry-mail", HOST, TOOL];
/** Where the recording's chunks, and a prompt's colours, cut the person's name, so no part holds it whole. */
const RECORDING_CUT = 12;
const PROMPT_CUT = 4;
/** The host's first letter as a JSON escape, so only a frame file's parsed strings hold the host's name. */
const ESCAPED_HOST = `\\u0071${HOST.slice(1)}`;
/** How many hex digits of a path's SHA-256 a redacted path prints, as export-findings.ts prints them. */
const HASH_DIGITS = 12;
/** Bytes a name can hold that a UTF-8 decoder reads alike or drops: two lone continuation bytes, and a BOM. */
const LONE_80 = 0x80;
const LONE_81 = 0x81;
/** UTF-8's byte order mark, whose bytes, read as text, a decoder drops at a name's start. */
const BYTE_ORDER_MARK: readonly number[] = [...new TextEncoder().encode("\uFEFF")];

/** How the report prints a path that holds a marker or a credential: its class and the hash of the path. */
function redactedAs(kind: string, path: string): string {
  return `<redacted:${kind}:${new Bun.CryptoHasher("sha256").update(path).digest("hex").slice(0, HASH_DIGITS)}>`;
}

/** A token in a provider's shape, made at random so that no file holds one. */
const PLANTED_TOKEN = ["ghp", "_", crypto.randomUUID().replaceAll("-", ""), "Zq8R"].join("");

const MARKERS = [
  "# this test tree's markers",
  "exclude private-records/",
  `person ${PERSON}`,
  `host ${HOST}`,
  `tool ${TOOL}`,
  "tool /glim+erdock-[a-z]+/",
  String.raw`tool /\.Quarry\//`,
  String.raw`tool /(?i:(?<![\p{L}\p{N}_])[\p{L}\p{N}]+-lead[\s,]+[QD][0-9]+(?![\p{L}\p{N}_]))/`,
  `allow tool docs/public-api.md /${TOOL}-compatible/`,
].join("\n");

const RECORDED = new TextEncoder().encode(`\u001b[1m$ \u001b[0mcd ${HOME}\r\n`);

/** The tracked files of the tree the export runs in, by path. */
const TRACKED: ReadonlyMap<string, string> = new Map([
  ["README.md", "# thing\n"],
  ["tool.sh", "#!/bin/sh\n"],
  [
    ".gitignore",
    "node_modules/\n\n# Local agent, planning and tool state; never part of the source.\n.scratch/\n\ndist/\n",
  ],
  [".gitleaksignore", "fingerprint:README.md:generic-api-key:1\n"],
  [".docs/notes.md", `${PERSON} on ${HOST}\n`],
  [".docs/bad-markers.txt", "exclude private-records/\n/a regex with no class/\n"],
  [".docs/oss-export-markers.txt", MARKERS],
  [".scratch/tracked.md", "local state committed by mistake\n"],
  ["docs/public-api.md", `The ${TOOL}-compatible flag stays.\n`],
  ["src/neutral.test.ts", 'const HOME = "/home/tester/.local/state";\nconst MAC = "/Users/you/work";\n'],
  [
    "src/clone.ts",
    'const ORIGIN = "git@github.com:acme/widget.git";\nconst NOBODY = "someone@example.com";\n',
  ],
  ["src/home.test.ts", `const HOME = "${HOME}";\n`],
  ["src/mailbox.ts", `// by ${PERSON}@quarry-mail.net\n`],
  ["src/slug.test.ts", `const FOLDER = "-home-${PERSON}-projects-thing";\n`],
  ["src/tool.ts", `// the ${TOOL.toUpperCase()} reads this\n`],
  ["src/tool-regex.ts", "// see glimmmerdock-internal\n"],
  ["src/regex-case.ts", "// .Quarry/ is private\n"],
  ["src/regex-case-public.ts", "// .quarry/ is a public program's folder\n"],
  [
    "fixtures/screen-corpus/session.json",
    JSON.stringify([
      RECORDED.subarray(0, RECORDING_CUT).toBase64(),
      RECORDED.subarray(RECORDING_CUT).toBase64(),
    ]),
  ],
  ["fixtures/screen-corpus/frames/session.json", `{"frames":["${ESCAPED_HOST} ready"]}`],
  [
    "fixtures/captures/prompt.ansi",
    `\u001b[32m${PERSON.slice(0, PROMPT_CUT)}\u001b[0m${PERSON.slice(PROMPT_CUT)} $ \n`,
  ],
  ["fixtures/captures/title.ansi", `\u001b]7;file://${HOST}/tmp\u0007$ \n`],
  ["apps/pipe/src/held.ts", `// ${TOOL}\n`],
  ["apps/pipe/src/acp/held.test.ts", `const HOME = "${HOME}";\n`],
]);

/** The tracked files the tree's own reviewed forms pass, and the markers file. */
const NEUTRAL = new Map(
  [
    "README.md",
    ".docs/oss-export-markers.txt",
    ".docs/bad-markers.txt",
    "src/neutral.test.ts",
    "src/clone.ts",
    "docs/public-api.md",
  ].map((path) => [path, TRACKED.get(path) ?? ""]),
);

/** A gitleaks that finds nothing, and leaves a file in TMPDIR to say it ran. */
const STAND_IN_GITLEAKS =
  '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" != --report-path ] || printf "[]" > "$2"; shift; done\n: > "$TMPDIR/stand-in-ran"\n';

interface Exported {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly folder: string;
}

/** Commits `tracked` and a link to the README in a new git tree, writes an untracked file beside them, runs `use`. */
async function withRepository<T>(
  tracked: ReadonlyMap<string, string>,
  use: (tree: string) => Promise<T>,
): Promise<T> {
  return await withTree(Object.fromEntries(tracked), async (tree) => {
    await setUpGit(tree, "init", "--quiet", "--initial-branch=main");
    await setUp(["ln", "-s", "README.md", "AGENTS.md"], { cwd: tree });
    if (tracked.has("tool.sh")) {
      await setUp(["chmod", "+x", "tool.sh"], { cwd: tree });
    }
    await setUpGit(tree, "add", "--force", "--", ".");
    await setUpGit(tree, "commit", "--quiet", "-m", "the tree");
    await Bun.write(`${tree}/untracked.txt`, `${PERSON}@quarry-mail.net\n`);
    await Bun.write(`${tree}/.programs/gitleaks`, STAND_IN_GITLEAKS);
    await setUp(["chmod", "+x", `${tree}/.programs/gitleaks`], { cwd: tree });
    return await use(tree);
  });
}

/**
 * The environment the export runs in: its temporary files in `tree`, and first on PATH the folder `pathFirst` names in
 * the tree, else the stand-in gitleaks when the tests use it.
 */
function environmentIn(tree: string, pathFirst?: string): Environment {
  const programs = [Bun.env.PATH ?? ""];
  if (pathFirst !== undefined) {
    programs.unshift(`${tree}/${pathFirst}`);
  } else if (isWithoutGitleaks) {
    programs.unshift(`${tree}/.programs`);
  }
  return Object.fromEntries([...Object.entries(Bun.env), ["PATH", programs.join(":")], ["TMPDIR", tree]]);
}

/** Runs the export in `tree` into `tree`/out, with `args` before the folder. */
async function exported(
  tree: string,
  { args = [], pathFirst }: { args?: readonly string[]; pathFirst?: string } = {},
): Promise<Exported> {
  const run = await runToEnd(["bash", EXPORT, ...args, `${tree}/out`], {
    cwd: tree,
    env: environmentIn(tree, pathFirst),
  });
  return { ...run, folder: `${tree}/out` };
}

/** What one export over a tree reported, and the files and links its folder holds after. */
interface Outcome {
  readonly exit: number;
  readonly hits: readonly string[];
  readonly printed: string;
  readonly files: readonly string[];
}

/** What `prepare` does to a committed tree before the export runs, and the arguments the export is given. */
interface ExportOptions {
  prepare?(tree: string): Promise<void>;
  readonly args?: readonly string[];
  /** A folder of the tree to put first on PATH, as a stand-in for a program the export runs. */
  readonly pathFirst?: string;
}

/** Commits NEUTRAL and `tracked` in a tree, has `prepare` change it, runs the export, and gives what it did. */
async function exportOf(
  tracked: ReadonlyMap<string, string>,
  { prepare, args = [], pathFirst }: ExportOptions = {},
): Promise<Outcome> {
  return await withRepository(new Map([...NEUTRAL, ...tracked]), async (tree) => {
    await prepare?.(tree);
    const options: { args: readonly string[]; pathFirst?: string } = { args };
    if (pathFirst !== undefined) {
      options.pathFirst = pathFirst;
    }
    const run = await exported(tree, options);
    const files: string[] = [];
    if (await exists(run.folder)) {
      files.push(...(await listing(run.folder)));
    }
    return { exit: run.exit, hits: hitsOf(run.stdout), printed: `${run.stdout}\n${run.stderr}`, files };
  });
}

/** Writes `bytes` at `path` in `tree` and commits it, whatever bytes its name holds. */
async function committedFile(
  tree: string,
  { path, bytes }: { path: string; bytes: Uint8Array | string },
): Promise<void> {
  await Bun.write(`${tree}/${path}`, bytes);
  await setUpGit(tree, "add", "--force", "--", path);
  await setUpGit(tree, "commit", "--quiet", "-m", "a file");
}

/** Makes a link at `path` to `target` in `tree` and commits it. */
async function committedLink(
  tree: string,
  { path, target }: { path: string; target: string },
): Promise<void> {
  const folder = path.slice(0, Math.max(0, path.lastIndexOf("/")));
  if (folder !== "") {
    await setUp(["mkdir", "-p", "--", folder], { cwd: tree });
  }
  await setUp(["ln", "-s", "--", target, path], { cwd: tree });
  await setUpGit(tree, "add", "--force", "--", path);
  await setUpGit(tree, "commit", "--quiet", "-m", "a link");
}

/** The hits a report lists, as `<class>\t<path>`, in its order. */
function hitsOf(stdout: string): string[] {
  return stdout
    .split("\n")
    .filter((line) => line.startsWith("HIT\t"))
    .map((line) => line.slice("HIT\t".length));
}

/** The files and links in `folder`, relative to it, sorted, read NUL-separated so a name of line feeds is one name. */
async function listing(folder: string): Promise<string[]> {
  const found = await runToEnd(["find", ".", "(", "-type", "f", "-o", "-type", "l", ")", "-print0"], {
    cwd: folder,
  });
  return found.stdout
    .split("\0")
    .filter((line) => line !== "")
    .map((line) => line.slice("./".length))
    .sort();
}

async function exists(path: string): Promise<boolean> {
  return (await runToEnd(["test", "-e", path], { cwd: "/" })).exit === 0;
}

export {
  BYTE_ORDER_MARK,
  CLEAN,
  committedFile,
  committedLink,
  EXPORT,
  environmentIn,
  exists,
  exported,
  exportOf,
  FAILED,
  FOUND,
  HELD_PATHS,
  hitsOf,
  isWithoutGitleaks,
  LONE_80,
  LONE_81,
  listing,
  MARKERS,
  MATCHED_TEXTS,
  NEUTRAL,
  type Outcome,
  PERSON,
  PLANTED_TOKEN,
  privateMarkers,
  redactedAs,
  TRACKED,
  withRepository,
};
