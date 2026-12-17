import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { replacePrivateFile, writePrivateFile } from "./private-file.ts";

/*
 * The other process of private-file.integration.test.ts, by the verb last on the command line.
 *
 * `replace` (or none) and `new` replace or make one file: the test starts one under a file-size limit it cannot write
 * past, so the write fails part way through the temporary, as a full disk would, or kills it part way through, as a
 * crash would; `new` first says on its error stream that it is ready, and writes once its input ends. Each says on one
 * line how the write ended.
 *
 * `watch` says on its error stream that it is looking, then looks at one file's name as fast as it can until the
 * file there is whole, saying on one line each size it found there, in order.
 *
 * `cut` starts `new` writers of the file, each in a folder of its own beside it, and kills each outright the moment its
 * first file appears there, as a crash or a power cut would, until one is killed part way through what it writes (one
 * may still finish first), at most a count of them. It says on one line what the file's name held after each, and
 * the last one's folder and whether it was cut part way.
 */

const [subject = "", count = "0", verb = "replace"]: readonly string[] = Bun.argv.slice(2);
const OWNER_ONLY = 0o600;
/** Looks at most this many times for a writer's first file before cutting it anyway: a count, never a clock. */
const MOST_LOOKS = 1_000_000;
/** Writers cut at most, one after another, until one is cut part way through its file. */
const MOST_CUTS = 20;

/** One writer cut: its folder, whether it was killed while what it wrote was short, and what its name then held. */
interface Cut {
  readonly dir: string;
  readonly isPartWay: boolean;
  readonly atName: "nothing" | "whole" | "part";
}

function codeOf(cause: unknown): string | undefined {
  if (cause instanceof Error && "code" in cause && typeof cause.code === "string") {
    return cause.code;
  }
  return undefined;
}

async function write(path: string, size: number): Promise<void> {
  let writeOf = replacePrivateFile;
  if (verb === "new") {
    writeOf = writePrivateFile;
  }
  const bytes = new Uint8Array(size);
  if (verb === "new") {
    // Started and ready: the cutter looks for its file only from here, however long starting took.
    await Bun.write(Bun.stderr, "ready\n");
    await Bun.stdin.text();
  }
  const written = writeOf(path, bytes, { mode: OWNER_ONLY, unique: crypto.randomUUID() });
  let said: Record<string, unknown> = { isReplaced: true };
  if (!written.ok) {
    said = {
      isReplaced: false,
      step: written.error.step,
      code: codeOf(written.error.cause),
      leftover: written.error.leftover ?? null,
    };
  }
  await Bun.write(Bun.stdout, `${JSON.stringify(said)}\n`);
}

async function watch(path: string, whole: number): Promise<void> {
  await Bun.write(Bun.stderr, "watching\n");
  const sizes: number[] = [];
  for (;;) {
    const size = lstatSync(path, { throwIfNoEntry: false })?.size;
    if (size !== undefined && sizes.at(-1) !== size) {
      sizes.push(size);
    }
    if (size === whole) {
      break;
    }
  }
  await Bun.write(Bun.stdout, `${JSON.stringify(sizes)}\n`);
}

/** What is at `path`: nothing, the whole of a `size`-byte file of zeros, or anything else. */
function foundAt(path: string, size: number): Cut["atName"] {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (found === undefined) {
    return "nothing";
  }
  if (found.size === size && Bun.hash(readFileSync(path)) === Bun.hash(new Uint8Array(size))) {
    return "whole";
  }
  return "part";
}

async function cutOnce(path: string, size: number, tries: number): Promise<Cut> {
  const dir = `${path.slice(0, path.lastIndexOf("/"))}/cut-${String(tries)}`;
  mkdirSync(dir);
  const name = `${dir}/${path.slice(path.lastIndexOf("/") + 1)}`;
  const writer = Bun.spawn([process.execPath, import.meta.path, name, `${size}`, "new"], {
    stdin: "pipe",
    stderr: "pipe",
  });
  await writer.stderr.getReader().read();
  await writer.stdin.end();
  for (let looks = 0; looks < MOST_LOOKS && readdirSync(dir).length === 0; looks += 1) {
    // Looking again at once is the point: the writer is cut as near the start of its file as can be.
  }
  writer.kill("SIGKILL");
  await writer.exited;
  const isShort = readdirSync(dir).some((entry) => lstatSync(`${dir}/${entry}`).size < size);
  return { dir, isPartWay: writer.signalCode === "SIGKILL" && isShort, atName: foundAt(name, size) };
}

async function cutUntilPartWay(path: string, size: number, earlier: readonly Cut[] = []): Promise<Cut[]> {
  const cut = await cutOnce(path, size, earlier.length);
  const cuts = [...earlier, cut];
  if (cut.isPartWay || cuts.length >= MOST_CUTS) {
    return cuts;
  }
  // Judged and not the one the test goes on with: its folder, and the file of up to `size` bytes in it, go now.
  rmSync(cut.dir, { recursive: true, force: true });
  return await cutUntilPartWay(path, size, cuts);
}

async function cutWriters(path: string, size: number): Promise<void> {
  const cuts = await cutUntilPartWay(path, size);
  const last = cuts.at(-1);
  const atNames = cuts.map((each) => each.atName);
  await Bun.write(Bun.stdout, `${JSON.stringify({ atNames, last })}\n`);
}

const verbs: Readonly<Record<string, (subject: string, count: number) => Promise<void>>> = {
  watch,
  cut: cutWriters,
  new: write,
  replace: write,
};
await verbs[verb]?.(subject, Number(count));
