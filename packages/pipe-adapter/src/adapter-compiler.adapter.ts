import { sdkSources } from "./embed.adapter.ts" with { type: "macro" };

/*
 * An adapter written against `@seatd/pipe-adapter`, made into one JavaScript file that any `bun` runs. The package
 * comes from this program, so the adapter's own project installs nothing of seatd's.
 */

const SDK = /^@seatd\/pipe-adapter$/u;
const PROTOCOL = /^@seatd\/protocol\/pipe-interfaces-(?:catalog|core)$/u;

/** The file's text. Its caller writes it where it is wanted. */
async function buildAdapter(entry: string): Promise<string> {
  const file = Bun.fileURLToPath(Bun.pathToFileURL(entry));
  const home = `${file.slice(0, file.lastIndexOf("/"))}/.seatd-pipe-adapter`;
  const sources = await sdkSources();
  const built = await Bun.build({
    entrypoints: [file],
    files: Object.fromEntries(Object.entries(sources).map(([name, text]) => [`${home}/${name}`, text])),
    target: "bun",
    format: "esm",
    plugins: [
      {
        name: "pipe-adapter-sdk",
        setup(builder: Bun.PluginBuilder): void {
          builder.onResolve({ filter: SDK }, () => ({ path: `${home}/pipe-adapter.ts` }));
          builder.onResolve({ filter: PROTOCOL }, ({ path }) => ({
            path: `${home}/${path.slice(path.lastIndexOf("/") + 1)}.ts`,
          }));
        },
      },
    ],
  });
  const [output] = built.outputs;
  if (!built.success || built.outputs.length !== 1 || output === undefined) {
    throw new AggregateError(built.logs, "an adapter must bundle to one JavaScript file");
  }
  return await output.text();
}

export { buildAdapter };
