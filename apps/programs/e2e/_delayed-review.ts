import { changed } from "../src/run/endpoint-wait.adapter.ts";
import type { Request } from "../src/run/reactions.policy.ts";

const peer: string = import.meta.path;
const limitMs = 60_000;

interface Message {
  readonly id: string;
  readonly request?: Request;
  readonly arguments?: { head: string };
}

// The same worker speaks the native JSONL protocol and the fixture adapter's
// envelope protocol. It accepts no invented interruption verb.
async function respond(home: string, message: Message): Promise<void> {
  const { id, request } = message;
  let args = message.arguments;
  if (request) {
    args = JSON.parse(request.payload).arguments;
  }
  if (!(args && ["ready", "old", "current", "sibling"].includes(args.head))) {
    throw new Error("Unexpected review");
  }
  const { head } = args;
  await Bun.write(`${home}/${head}-${crypto.randomUUID()}.applied`, id);
  if (head === "old") {
    await changed(
      home,
      { signal: new AbortController().signal, deadline: Date.now() + limitMs },
      async () => {
        if (await Bun.file(`${home}/release`).exists()) {
          return true;
        }
      },
    );
  }
  let outcome = "Reviewed";
  if (head === "ready") {
    outcome = "Ready";
  }
  const result = { outcome, fields: { head } };
  let reply: unknown = { id, ...result };
  if (request) {
    reply = { id, receipt: { request, application: id, ...result } };
  }
  await Bun.stdout.write(`${JSON.stringify(reply)}\n`);
}

if (Bun.main === peer) {
  const [, , home] = Bun.argv;
  if (!home) {
    throw new Error("Missing private directory");
  }
  for await (const line of console) {
    await respond(home, JSON.parse(line));
  }
}

export { peer };
