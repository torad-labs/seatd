import type { History } from "../src/run/reactions.policy.ts";

const REPLAY = Bun.fileURLToPath(new URL("./_curriculum-replay.ts", import.meta.url));
const OPTIONAL = /(?:@seatd|packages)\/(?:gym|signals)(?:\/|$)/u;

/** Runs the committed inputs against the executor without either optional package. */
async function stripped(home: string, histories: readonly History[]): Promise<void> {
  const built = await Bun.build({
    entrypoints: [REPLAY],
    target: "bun",
    format: "esm",
    plugins: [
      {
        name: "execution-only",
        setup(builder: Bun.PluginBuilder): void {
          builder.onResolve({ filter: OPTIONAL }, ({ path }) => {
            throw new Error(`Execution cannot depend on ${path}`);
          });
        },
      },
    ],
  });
  const [entry] = built.outputs;
  if (!entry || built.outputs.length !== 1) {
    throw new Error("Expected a self-contained replay module");
  }
  const file = `${home}/replay.mjs`;
  await Bun.write(file, entry, { createPath: true });
  const processRun = Bun.spawn([process.execPath, "--no-install", file], {
    cwd: home,
    env: {},
    stdin: Response.json(histories),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, text, failure] = await Promise.all([
    processRun.exited,
    new Response(processRun.stdout).text(),
    new Response(processRun.stderr).text(),
  ]);
  if (status !== 0 || text !== JSON.stringify(histories.map(({ entries }) => entries.at(-1)?.cut))) {
    throw new Error(`Stripped replay diverged: ${failure}`);
  }
}

export { stripped };
