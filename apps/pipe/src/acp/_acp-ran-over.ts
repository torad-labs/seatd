import { ownFolder, owning } from "./_acp-owned-processes.ts";

/*
 * A `bun test` run over test files written as source text into a folder of its own, as the check runs the suite (a
 * concurrent glob, the files of a worker in one process): for the cases that ask what a test file leaves behind when a
 * test of it fails or times out, which cannot be asked of the file that runs them (`acp-wait-owned.integration.test.ts`,
 * `acp-scene-leftovers.integration.test.ts`).
 */

interface Ran {
  readonly folder: string;
  readonly report: string;
  readonly code: number;
}

/**
 * Runs `bun test` over the `.test.ts` among `files`, written into a folder of its own. The folder is the caller's to
 * remove when it has looked, and is registered to be removed with the test file all the same (`ownFolder`).
 */
async function ranOver(files: Readonly<Record<string, string>>, flags: readonly string[]): Promise<Ran> {
  const folder = `/tmp/acpw-${crypto.randomUUID()}`;
  ownFolder(folder);
  await Bun.write(`${folder}/bunfig.toml`, '[test]\nconcurrentTestGlob = "**/*.test.ts"\n');
  const names = Object.keys(files);
  await Promise.all(names.map((name) => Bun.write(`${folder}/${name}`, files[name] ?? "")));
  const run = owning(
    Bun.spawn({
      cmd: [
        Bun.argv[0] ?? "bun",
        "test",
        ...flags,
        "--timeout=30000",
        ...names.filter((name) => name.endsWith(".test.ts")),
      ],
      cwd: folder,
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  const [out, err, code] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  return { folder, report: `${out}\n${err}`, code };
}

export type { Ran };
export { ranOver };
