import { waitForRelease } from "./_batch-peer.ts";

const DEADLINE_MS = 90_000;
const peer: string = import.meta.path;

// A directory gate belongs to the test, not the daemon. It stays closed across
// a restart so we can put a capture between the application and its receipt.
async function serve(home: string, hold: string): Promise<void> {
  for await (const line of console) {
    const { id, name }: { id: string; name: string } = JSON.parse(line);
    await Bun.write(`${home}/${name}-${crypto.randomUUID()}.applied`, id);
    if (name === hold) {
      await waitForRelease(home, "resume", DEADLINE_MS);
    }
    let outcome = `${name}.ok`;
    if (hold === "reject" && name === "release") {
      outcome = "release.failed";
    }
    await Bun.stdout.write(`${JSON.stringify({ id, outcome, fields: {} })}\n`);
  }
}

if (Bun.main === peer) {
  const [, , home, hold] = process.argv;
  if (!(home && hold)) {
    throw new Error("Missing operation gate");
  }
  await serve(home, hold);
}

export { peer };
