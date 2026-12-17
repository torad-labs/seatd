import { makeSharedFolder } from "./_acp-owned-processes.ts";

/*
 * The folder a test process builds the packaged launcher into (`_acp-product-build.adapter.ts`): its own, made
 * exclusively under a name no other process has, so no two runs, of one checkout or of many, ever share or replace one.
 *
 * Its removal belongs to a helper that outlives the tests and is tied to the process by a pipe, never by a number: a
 * `sh` started when this module is evaluated (no test is running then, so Bun does not count it a dangling process
 * and end it), whose standard input is a pipe from this process. When that pipe closes, however this process ended, a
 * kill included, the helper removes exactly the folder it was given and exits. It signals nothing, so a number the
 * system has given to another process is never at risk. It is unreferenced, so it keeps `bun test` from exiting no more
 * than the pipe does.
 *
 * Were the helper itself killed, the folder stays, and the next build of any process of this user removes it: the folder
 * records its owner's process number and start time (read from `ps` in one fixed zone and locale, so the text is the
 * same whoever reads it), and one whose owner is no longer that process is removed. A folder
 * whose owner cannot be read is never removed.
 */

const PREFIX = `seatd-acp-product-build-${process.getuid?.() ?? 0}-`;
const OWNER_FILE = "owner";
const OWNER_RECORD = /^(?<pid>\d+) (?<start>.+)$/u;
/** Where build folders are made unless a claim names another place, as this adapter's own tests do. */
const DEFAULT_ROOT = "/tmp";
const NAME = `${PREFIX}${crypto.randomUUID()}`;

/** The kinds of trouble this adapter can meet; each is said once. */
type Trouble = "remover" | "start" | "owner" | "listing";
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

/**
 * Starts the helper at module evaluation, before the folder's place is known: it first reads that place as a line from
 * its standard input, and removes `name` there once the input closes. A process that ends before the claim sent the
 * place has nothing to remove.
 */
function startRemover(name: string): Bun.Subprocess<"pipe", "ignore", "ignore"> | undefined {
  try {
    const remover = Bun.spawn({
      cmd: ["sh", "-c", 'read -r root && cat >/dev/null && rm -rf -- "$root/$1"', "sh", name],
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

/** Whether the folder's recorded owner is no longer that process. Unreadable, or unsure, is not gone. */
async function isOwnerGone(folder: string): Promise<boolean> {
  let record: string;
  try {
    record = await Bun.file(`${folder}/${OWNER_FILE}`).text();
  } catch (error: unknown) {
    if (!isMissing(error)) {
      sayTrouble("owner", `the owner of ${folder} could not be read`, error);
    }
    return false;
  }
  const owner = OWNER_RECORD.exec(record.trim())?.groups;
  if (owner?.pid === undefined || owner.start === undefined) {
    return false;
  }
  const now = startOf(Number(owner.pid));
  return now.kind === "none" || (now.kind === "at" && now.value !== owner.start);
}

/** Removes the build folders of this user whose owner is gone: what a killed helper left. */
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
    if (folder !== `${root}/${NAME}` && (await isOwnerGone(folder))) {
      // `rm -rf` does not mind a folder another run has just removed; nothing it says can fail this claim.
      Bun.spawnSync(["rm", "-rf", "--", folder], { stdout: "ignore", stderr: "ignore" });
    }
  }
}

/** Tells the helper where the folder will be, before it exists, so a kill at any point after leaves nothing unowned. */
async function tellRemover(root: string): Promise<void> {
  if (claimedRoot !== undefined) {
    if (claimedRoot !== root) {
      throw new Error(`this process's build folder was claimed in ${claimedRoot}, not ${root}`);
    }
    return;
  }
  claimedRoot = root;
  if (remover !== undefined) {
    remover.stdin.write(`${root}\n`);
    await remover.stdin.flush();
  }
}

/** This process's build folder in `root` (an absolute path to a folder that exists), made now and exclusively, with its owner recorded. */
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
  const mine = startOf(process.pid);
  if (mine.kind === "at") {
    await Bun.write(`${folder}/${OWNER_FILE}`, `${process.pid} ${mine.value}`);
  }
  return folder;
}

export { claimBuildFolder, PREFIX };
