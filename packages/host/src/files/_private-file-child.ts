import { lstatSync, readdirSync } from "node:fs";
import { replacePrivateFile, writePrivateFile } from "./private-file.ts";

/*
 * The other processes of private-file.integration.test.ts, by the verb last on the command line.
 *
 * `replace` (or none) and `new` replace or make one file once their input ends: the test starts one under a file-size
 * limit it cannot write past, so the write fails part way through the temporary, as a full disk would, or has it
 * killed part way through, as a crash would. Each says on one line how the write ended.
 *
 * `watch` and `cut` say on their error stream that they are looking, then look as fast as they can: `watch` at one
 * file's name until the file there is whole, saying on one line each size it found there, in order; `cut` at a folder
 * until a writer's first file appears there, killing the writer outright that moment, as a crash or a power cut
 * would stop it part way through that file.
 */

const [subject = "", count = "0", verb = "replace"]: readonly string[] = Bun.argv.slice(2);
const OWNER_ONLY = 0o600;

function codeOf(cause: unknown): string | undefined {
  if (cause instanceof Error && "code" in cause && typeof cause.code === "string") {
    return cause.code;
  }
  return undefined;
}

async function write(path: string, size: number): Promise<void> {
  await Bun.stdin.text();
  let writeOf = replacePrivateFile;
  if (verb === "new") {
    writeOf = writePrivateFile;
  }
  const written = writeOf(path, new Uint8Array(size), { mode: OWNER_ONLY, unique: crypto.randomUUID() });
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

async function cut(dir: string, writer: number): Promise<void> {
  await Bun.write(Bun.stderr, "watching\n");
  while (readdirSync(dir).length === 0) {
    // Looking again at once is the point: the writer is cut as near the start of its file as can be.
  }
  process.kill(writer, "SIGKILL");
}

const verbs: Readonly<Record<string, (subject: string, count: number) => Promise<void>>> = {
  watch,
  cut,
  new: write,
  replace: write,
};
await verbs[verb]?.(subject, Number(count));
