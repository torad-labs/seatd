// Integration tests run concurrently (bunfig.toml), so each test makes and removes its own folder.
async function inTempRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = `/tmp/seatd-acp-memory-${crypto.randomUUID()}`;
  try {
    await run(root);
  } finally {
    await Bun.$`rm -rf ${root}`.quiet();
  }
}

export { inTempRoot };
