import { prepareRootFolder } from "#adapters/host-files/root-folder.adapter.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";

interface HomeFolders {
  readonly dir: string;
  readonly rootDir: AbsolutePath;
  readonly providerBinDir: AbsolutePath;
}

/** Of a UUID in a folder name: the path must stay short enough for `seatd-pipe` to keep its streams under it. */
const NAME_LENGTH = 8;

function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`harness path refused: ${raw}`);
  }
  return parsed.value;
}

/** The folders of a fresh home under /tmp, made through the host-files adapter. */
export function prepareHomeFolders(): HomeFolders {
  const dir = `/tmp/seatd-e2e-${crypto.randomUUID().slice(0, NAME_LENGTH)}`;
  const rootDir = absolute(`${dir}/root`);
  const providerBinDir = absolute(`${dir}/bin`);
  prepareRootFolder(rootDir);
  prepareRootFolder(providerBinDir);
  return { dir, rootDir, providerBinDir };
}
