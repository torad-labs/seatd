import { bunPinOf, RUNNING_BUN } from "./bun-pin.ts";
import { TEMP_FOLDER } from "./environment.ts";

/** Bun's own name for this machine in the packages it publishes. */
const PACKAGE = `bun-${process.platform}-${process.arch.replace("arm64", "aarch64")}`;

/**
 * The Bun the tree at `root` pins: the one running this when it is that one, else one fetched once and kept in the
 * person's cache for every tree, so a machine whose own Bun is another version needs nothing installed.
 */
async function pinnedBun(root: string): Promise<string> {
  const pin = bunPinOf(await Bun.file(`${root}/.tool-versions`).text());
  if (pin === undefined) {
    throw new Error(`no bun pin in ${root}/.tool-versions`);
  }
  if (pin === Bun.version) {
    return RUNNING_BUN;
  }
  const folder = `${Bun.env.XDG_CACHE_HOME ?? `${Bun.env.HOME}/.cache`}/seatd/${PACKAGE}-${pin}`;
  const kept = `${folder}/bun`;
  if (await Bun.file(kept).exists()) {
    return kept;
  }
  console.log(`fetching Bun ${pin}, once`);
  const url = `https://registry.npmjs.org/@oven/${PACKAGE}/-/${PACKAGE}-${pin}.tgz`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${url} answered ${response.status}`);
  }
  const packed = `${TEMP_FOLDER}/seatd-bun-${crypto.randomUUID()}.tgz`;
  await Bun.write(packed, response);
  // Unpacked beside its place, then renamed, so a check that starts meanwhile finds the whole program or none.
  const beside = `${folder}/${crypto.randomUUID()}`;
  await Bun.$`mkdir -p ${beside} && tar -xzf ${packed} -C ${beside} && mv ${beside}/package/bin/bun ${kept} && rm -rf ${beside} ${packed}`;
  return kept;
}

export { pinnedBun };
