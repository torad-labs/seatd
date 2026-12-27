import { createSeatdClient } from "@seatd/client/seatd-client";
import type { JsonObject } from "@seatd/protocol/json-value.types";

// Each line is a barrier: reconnect only when the test has booted the requested daemon.
for await (const line of console) {
  // Bun yields an empty final line when the parent closes stdin after a newline.
  if (line === "") {
    break;
  }
  const { socketPath, token, adoption }: { socketPath: string; token: string; adoption: JsonObject } =
    JSON.parse(line);
  const opened = await createSeatdClient({ socketPath, token });
  if (!opened.ok) {
    throw new Error(opened.error.reason);
  }
  const client = opened.value;
  try {
    const read = (): { ok: true; value: true } => ({ ok: true, value: true });
    const owner = await client.call("isolationStatus", { args: {}, read });
    const claim = await client.call("pipeSpawn", { args: adoption, read });
    const result = [owner, claim].map((reply) => {
      if (reply.ok) {
        return "accepted";
      }
      if (reply.error.kind !== "refused") {
        throw new Error(reply.error.reason);
      }
      return reply.error.error;
    });
    await Bun.stdout.write(`${result.join(" ")}\n`);
  } finally {
    client.close();
  }
}
