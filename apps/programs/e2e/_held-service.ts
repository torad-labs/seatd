import { waitForRelease } from "./_batch-peer.ts";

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
    await waitForRelease(home, "resume", timeoutMs);
    await Bun.stdout.write(
      `${JSON.stringify({ id, outcome: "Graded", fields: {}, served: client.snapshot })}\n`,
    );
  }
}

export { heldService };
