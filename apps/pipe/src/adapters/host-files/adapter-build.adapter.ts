import { buildAdapter } from "@seatd/pipe-adapter/compiler";
import { replacePrivateFileSync } from "./replace-file.adapter.ts";

/* `seatd-pipe adapter build`: an adapter's TypeScript made into the one file its profile's `argv` names. */

const BUILD_ARGUMENTS = 2;

async function buildAdapterCommand(args: readonly string[]): Promise<0 | 1 | 2> {
  const [entry, out] = args;
  if (args.length !== BUILD_ARGUMENTS || entry === undefined || out === undefined) {
    process.stderr.write("usage: seatd-pipe adapter build ADAPTER.ts OUT.js\n");
    return 2;
  }
  try {
    const code = await buildAdapter(entry);
    replacePrivateFileSync(Bun.fileURLToPath(Bun.pathToFileURL(out)), code);
    return 0;
  } catch (error) {
    process.stderr.write(`seatd-pipe: ${String(error)}\n`);
    return 1;
  }
}

export { buildAdapterCommand };
