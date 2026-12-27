async function withTree<T>(
  files: Readonly<Record<string, string>>,
  run: (directory: string) => Promise<T>,
): Promise<T> {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-workflow.XXXXXXXX"]);
  if (!made.success) {
    throw new Error(made.stderr.toString());
  }
  const directory = made.stdout.toString().trim();
  using _fixture = {
    [Symbol.dispose](): void {
      const removed = Bun.spawnSync(["rm", "-rf", "--", directory]);
      if (!removed.success) {
        throw new Error(removed.stderr.toString());
      }
    },
  };
  await Promise.all(Object.entries(files).map(([name, text]) => Bun.write(`${directory}/${name}`, text)));
  return await run(directory);
}

export { withTree };
