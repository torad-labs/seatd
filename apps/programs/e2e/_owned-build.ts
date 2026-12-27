import { changed } from "../src/run/endpoint-wait.adapter.ts";

const deadlineMs = 90_000;
const buildPeer: string = import.meta.path;

if (Bun.main === buildPeer) {
  const [, , home] = Bun.argv;
  if (home === undefined || home === "") {
    throw new Error("Missing build directory");
  }
  const { head }: { head?: string } = await Bun.stdin.json();
  if (head !== undefined && head !== "") {
    const marker = `${home}/${head}-${crypto.randomUUID()}`;
    await Bun.write(`${marker}.started`, String(process.pid));
    if (head !== "new") {
      await changed(
        home,
        { deadline: Date.now() + deadlineMs, signal: new AbortController().signal },
        async () => {
          if (await Bun.file(`${home}/release-${head}`).exists()) {
            return true;
          }
        },
      );
    }
    // This effect must never happen for a displaced build, even when its
    // gate opens later. A surviving sibling proves that the gate still works.
    await Bun.write(`${marker}.published`, head);
  }
  await Bun.stdout.write(JSON.stringify({ built: head ?? "ready" }));
}

export { buildPeer };
