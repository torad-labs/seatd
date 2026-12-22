/** Bun macro: the package's own sources, so a compiled `seatd-pipe` builds adapters on a host with no checkout. */
export async function sdkSources(): Promise<Record<string, string>> {
  const protocol = `${import.meta.dir}/../../protocol/src`;
  const files: Record<string, string> = {
    "pipe-adapter.ts": `${import.meta.dir}/pipe-adapter.ts`,
    "adapter-peer.service.ts": `${import.meta.dir}/adapter-peer.service.ts`,
    "adapter-run.service.ts": `${import.meta.dir}/adapter-run.service.ts`,
    "pipe-interfaces-catalog.ts": `${protocol}/pipe-interfaces-catalog.ts`,
    "pipe-interfaces-core.ts": `${protocol}/pipe-interfaces-core.ts`,
  };
  const entries = Object.entries(files).map(
    async ([name, path]) => [name, await Bun.file(path).text()] as const,
  );
  return Object.fromEntries(await Promise.all(entries));
}
