import { expect, test } from "bun:test";
import { pair } from "../src/run/_confined-pair.ts";
import { fixture, send, TIMEOUT_MS, writer } from "./_batch.ts";

test(
  "a run with two confined capabilities transforms once in each, settles and shows both artifacts",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    using _writer = writer(daemon.place.root);
    const id = "pair";
    const subject = "résumé";
    expect(await send(daemon, { id, action: "run", plan: pair, subject })).toMatchObject({
      ok: true,
      reply: { cut: { phase: "closed", disposition: "success", cleanup: "proven" } },
    });
    expect(await send(daemon, { id, action: "show" })).toMatchObject({
      ok: true,
      reply: {
        endpoint: { settled: true },
        artifact: { content: subject },
        artifacts: [{ content: subject }, { content: subject }],
      },
    });
  },
  TIMEOUT_MS,
);
