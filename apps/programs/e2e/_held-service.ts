import { changed } from "../src/run/endpoint-wait.adapter.ts";

const heldService: string = import.meta.path;
const timeoutMs = 90_000;
if (Bun.main === heldService) {
  const [, , home] = Bun.argv;
  if (!home) {
    throw new Error("Missing fixture directory");
  }
  for await (const line of console) {
    const { id, client }: { id: string; client: { snapshot: string } } = JSON.parse(line);
    await Bun.write(`${home}/grade-${crypto.randomUUID()}.applied`, id);
    await changed(
      home,
      { signal: new AbortController().signal, deadline: Date.now() + timeoutMs },
      async () => {
        if (await Bun.file(`${home}/resume`).exists()) {
          return true;
        }
      },
    );
    await Bun.stdout.write(
      `${JSON.stringify({ id, outcome: "Graded", fields: {}, served: client.snapshot })}\n`,
    );
  }
}

export { heldService };
