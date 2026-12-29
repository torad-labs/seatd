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
  // A helper whose creation changes topology without changing its parent's registration.
  children.push(Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" }));
  await Bun.stdout.write("helper ready\n");
}

export {};
