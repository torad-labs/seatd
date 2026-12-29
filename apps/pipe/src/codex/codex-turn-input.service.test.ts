import { expect, test } from "bun:test";
import { waitUntil } from "../acp/_acp-wait.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import { notifyFrom, openCodexWorld, resultsOf } from "./_codex-events-world.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";

/* What Codex is given of a message's attachments, as codex-cli 0.170.0's `UserInput`. */

const IMAGE = wireObject([
  ["type", "base64"],
  ["media_type", "image/png"],
  ["data", "iVBORw0KGgo="],
]);
const PDF = wireObject([
  ["type", "base64"],
  ["media_type", "application/pdf"],
  ["data", "JVBERi0="],
]);

test("an attached image reaches Codex as one, and a document or a linked image as where it is", async () => {
  const codex = createFakeCodex((method) => {
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-1" } } };
    }
    return { kind: "result", result: { turn: { id: "turn-1" } } };
  });
  const world = await openCodexWorld([codex]);
  const content = [
    { type: "text", text: "Compare these" },
    { type: "image", source: IMAGE },
    { type: "image", source: { type: "url", url: "https://example.test/a.png" } },
    { type: "document", title: "report.pdf", source: PDF },
  ];
  world.stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content } });
  await waitUntil(() => codex.hasStarted("turn-1"), "turn started");
  notifyFrom(codex, "turn/completed", { turn: { id: "turn-1", status: "completed" } });
  await waitUntil(() => resultsOf(world).length === 1, "turn over");
  world.stdin.end();
  await world.running;

  expect(codex.calls.find(({ method }) => method === "turn/start")?.params.input).toEqual([
    { type: "text", text: "Compare these" },
    { type: "image", url: "data:image/png;base64,iVBORw0KGgo=" },
    { type: "text", text: expect.stringContaining("https://example.test/a.png") },
    { type: "text", text: expect.stringContaining('"report.pdf" (application/pdf): /attached/file') },
  ]);
});
