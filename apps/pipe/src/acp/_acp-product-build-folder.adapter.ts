import { makeSharedFolder } from "./_acp-owned-processes.ts";

/*
 * The folder a test process builds the packaged launcher into (`_acp-product-build.adapter.ts`): its own, made
 * exclusively under a name no other process has, so no two runs, of one checkout or of many, ever share or replace one.
 *
 * The name says who owns the folder: the owner's process number and start time (read from `ps` in one fixed zone and
 * locale, so the text is the same whoever reads it), then a random part. The make is atomic, so the claim and the
 * owner's identity come into being together; no folder exists whose owner is not in its name, and nothing is read from
 * inside it to learn who owns it.
 *
 * Its removal belongs to a helper that outlives the tests and is tied to the process by a pipe, never by a number: a
 * `sh` started when this module is evaluated (no test is running then, so Bun does not count it a dangling process
 * and end it), whose standard input is a pipe from this process. When that pipe closes, however this process ended, a
 * kill included, the helper removes exactly the folder it was given and exits. It signals nothing, so a number the
 * system has given to another process is never at risk. It is unreferenced, so it keeps `bun test` from exiting no more
 * than the pipe does.
 *
 * Were the helper killed, or did a kill come while the make was still running (so the helper removed nothing yet), the
 * folder stays, and the next build of any process of this user removes it: its name carries an owner that is no longer
 * that process. A name that carries no readable owner is never removed.
 *
 * Folders made by builds before the owner was put in the name are told apart by their name and handled as those builds
 * did (`isOldOwnerGone`).
 */

const PREFIX = `seatd-acp-product-build-${process.getuid?.() ?? 0}-`;
/** Where build folders are made unless a claim names another place, as this adapter's own tests do. */
const DEFAULT_ROOT = "/tmp";
const UNKNOWN_START = "unknown";
const NOT_PATH_SAFE = /[^A-Za-z0-9]+/gu;
const OLD_FOLDER_NAME = new RegExp(`^${PREFIX}[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$`, "u");
const OLD_OWNER_RECORD = /^(?<pid>\d+) (?<start>.+)$/u;
const FOLDER_NAME = new RegExp(
  `^${PREFIX}(?<pid>\\d+)-(?<start>[A-Za-z0-9_]+)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$`,
  "u",
);

/** The kinds of trouble this adapter can meet; each is said once. */
type Trouble = "remover" | "start" | "listing" | "owner";
const said = new Set<Trouble>();

/**
 * What this process could not do, said once for each kind on stderr. Never an error event: the look at other runs'
 * folders is a courtesy, and an event would fail whichever test is running. One kind said does not hide another.
 */
function sayTrouble(kind: Trouble, what: string, error: unknown): void {
  if (!said.has(kind)) {
    said.add(kind);
    process.stderr.write(`seatd-pipe test build folder: ${what}: ${String(error)}\n`);
  }
}

/** Whether the error is the system saying the path is not there, which for a folder another run removes is no trouble. */
function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

type Start =
  | { readonly kind: "at"; readonly value: string }
  | { readonly kind: "none" }
  | { readonly kind: "unknown" };

/** `ps` prints a start as local time: both sides read it in this zone and locale, whatever the reader's own. */
const PS_ENVIRONMENT: Readonly<Record<string, string | undefined>> = {
  ...Bun.env,
  ...Object.fromEntries([
    ["TZ", "UTC"],
    ["LC_ALL", "C"],
  ]),
};

/** When process `pid` started, the same text for every reader; `none` when the system says there is no such process. */
function startOf(pid: number): Start {
  try {
    const looked = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], {
      env: PS_ENVIRONMENT,
      stdout: "pipe",
      stderr: "ignore",
    });
    const value = looked.stdout.toString().trim();
    if (looked.exitCode === 0 && value.length > 0) {
      return { kind: "at", value };
    }
    if (looked.exitCode === 1 && value.length === 0) {
      return { kind: "none" };
    }
  } catch (error: unknown) {
    sayTrouble("start", `the start of process ${pid} could not be read`, error);
  }
  return { kind: "unknown" };
}

/** A start as a part of a folder's name. */
function tokenOfStart(value: string): string {
  return value.replace(NOT_PATH_SAFE, "_");
}

/** The start of process `pid` as a part of a folder's name; `unknown` when the system does not say. */
function startTokenOf(pid: number): string {
  const start = startOf(pid);
  if (start.kind === "at") {
    return tokenOfStart(start.value);
  }
  return UNKNOWN_START;
}

/** The name of a folder owned by process `pid` that started as `token` says. */
function nameOf(pid: number, token: string): string {
  return `${PREFIX}${pid}-${token}-${crypto.randomUUID()}`;
}

const NAME = nameOf(process.pid, startTokenOf(process.pid));

/** The process number and start a record from before the owner was put in the name holds; none when it holds no such pair. */
function oldRecordOf(record: string): { readonly pid: number; readonly start: string } | undefined {
  const owner = OLD_OWNER_RECORD.exec(record.trim())?.groups;
  if (owner?.pid === undefined || owner.start === undefined) {
    return undefined;
  }
  return { pid: Number(owner.pid), start: owner.start };
}

/**
 * For folders made by builds before the owner was put in the name: those hold a record, `<pid> <start>`, inside. One
 * whose record names a process that is gone, or that started at another time, is removed, as those builds removed it.
 * One with no record, or a live owner, is kept: it cannot be proven dead. This exists only for those folders, and can be
 * deleted with them.
 */
async function isOldOwnerGone(folder: string): Promise<boolean> {
  if (!OLD_FOLDER_NAME.test(folder.slice(folder.lastIndexOf("/") + 1))) {
    return false;
  }
  let record: string;
  try {
    record = await Bun.file(`${folder}/owner`).text();
  } catch (error: unknown) {
    if (!isMissing(error)) {
      sayTrouble("owner", `the owner of ${folder} could not be read`, error);
    }
    return false;
  }
  const owner = oldRecordOf(record);
  if (owner === undefined) {
    return false;
  }
  const now = startOf(owner.pid);
  return now.kind === "none" || (now.kind === "at" && now.value !== owner.start);
}

/**
 * Starts the helper at module evaluation, before the folder's place is known: it first reads that place as a line from
 * its standard input, exactly as sent, and removes `name` there once the input closes. A process that ends before the
 * claim sent the place has nothing to remove.
 */
function startRemover(name: string): Bun.Subprocess<"pipe", "ignore", "ignore"> | undefined {
  try {
    const remover = Bun.spawn({
      cmd: ["sh", "-c", 'IFS= read -r root && cat >/dev/null && rm -rf -- "$root/$1"', "sh", name],
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
      detached: true,
    });
    remover.unref();
    remover.stdin.unref?.();
    return remover;
  } catch (error: unknown) {
    sayTrouble("remover", "the helper that removes this run's folder did not start", error);
    return undefined;
  }
}

const remover = startRemover(NAME);
/** The place this process's folder was claimed in; the helper was told it once and holds to it. */
let claimedRoot: string | undefined;

/** Whether the folder's name carries an owner that is no longer that process. A name without one, or unsure, is not gone. */
function isOwnerGone(folder: string): boolean {
  const owner = FOLDER_NAME.exec(folder.slice(folder.lastIndexOf("/") + 1))?.groups;
  if (owner?.pid === undefined || owner.start === undefined || owner.start === UNKNOWN_START) {
    return false;
  }
  const now = startOf(Number(owner.pid));
  return now.kind === "none" || (now.kind === "at" && tokenOfStart(now.value) !== owner.start);
}

/** Removes the build folders of this user whose owner is gone: what a killed helper or a kill during the make left. */
async function removeLeftovers(root: string): Promise<void> {
  let found: string[];
  try {
    found = [...new Bun.Glob(`${PREFIX}*`).scanSync({ cwd: root, onlyFiles: false, absolute: true })];
  } catch (error: unknown) {
    if (!isMissing(error)) {
      sayTrouble("listing", "the temporary folder could not be listed", error);
    }
    return;
  }
  for (const folder of found) {
    if (folder !== `${root}/${NAME}` && (isOwnerGone(folder) || (await isOldOwnerGone(folder)))) {
      // `rm -rf` does not mind a folder another run has just removed; nothing it says can fail this claim.
      Bun.spawnSync(["rm", "-rf", "--", folder], { stdout: "ignore", stderr: "ignore" });
    }
  }
}

/**
 * Tells the helper where the folder will be, before it exists, so a kill at any point after leaves nothing unowned. A
 * helper that is gone cannot be told: that is a trouble said, never a failed claim.
 */
async function tellRemover(root: string): Promise<void> {
  if (claimedRoot !== undefined) {
    if (claimedRoot !== root) {
      throw new Error(`this process's build folder was claimed in ${claimedRoot}, not ${root}`);
    }
    return;
  }
  claimedRoot = root;
  if (remover === undefined) {
    return;
  }
  try {
    // A pipe whose reader has ended may take the write without a word, so the helper's own end is looked at first.
    if (remover.exitCode !== null || remover.signalCode !== null) {
      throw new Error(`it ended (${remover.signalCode ?? remover.exitCode})`);
    }
    remover.stdin.write(`${root}\n`);
    await remover.stdin.flush();
  } catch (error: unknown) {
    sayTrouble("remover", "the helper that removes this run's folder could not be told where it is", error);
  }
}

/** This process's build folder in `root` (an absolute path to a folder that exists), made now and exclusively. */
async function claimBuildFolder(root: string = DEFAULT_ROOT): Promise<string> {
  if (!root.startsWith("/") || root.includes("\n")) {
    throw new Error(`a build folder is claimed in an absolute path of one line, not ${JSON.stringify(root)}`);
  }
  const folder = `${root}/${NAME}`;
  await tellRemover(root);
  await removeLeftovers(root);
  // A folder of this name is this process's own earlier build, made again after it was lost.
  Bun.spawnSync(["rm", "-rf", "--", folder]);
  makeSharedFolder(folder);
  return folder;
}

export { claimBuildFolder, nameOf, oldRecordOf, PREFIX, startTokenOf };
