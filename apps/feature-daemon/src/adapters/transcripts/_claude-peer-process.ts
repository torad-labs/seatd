const KEEP_ALIVE_MS = 1000;
const children: ReturnType<typeof Bun.spawn>[] = [];
setInterval(() => {
  // A real external program whose process identity remains available to the registry tests.
}, KEEP_ALIVE_MS);
process.on("SIGTERM", async (): Promise<void> => {
  for (const child of children) {
    child.kill();
  }
  await Promise.all(children.map((child) => child.exited));
  process.exit(0);
});
await Bun.stdout.write("ready\n");
for await (const _chunk of Bun.stdin.stream()) {
  const child = Bun.spawn(
    [process.execPath, Bun.fileURLToPath(new URL("./_claude-peer-worker.ts", import.meta.url))],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  children.push(child);
  const reader = child.stdout.getReader();
  await reader.read();
  reader.releaseLock();
  await Bun.stdout.write("helper ready\n");
}

export {};
