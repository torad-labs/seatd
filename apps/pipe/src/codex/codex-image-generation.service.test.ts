import { expect, test } from "bun:test";
import { waitUntil } from "../acp/_acp-wait.ts";
import { notifyFrom, notifyStep, openCodexWorld, resultsOf, userLine } from "./_codex-events-world.ts";
import { oneTurnCodex } from "./_codex-fake-server.ts";

/*
 * An image Codex generates is shown by the file Codex saved it to. The step carries the image itself inline, about a
 * megabyte of base64 (`result`), and none of it reaches Desktop: a card that held it would put a megabyte into the
 * conversation for every image. Codex's app-server is the fake at the edge; the step's fields are codex-cli 0.170.0's
 * `ImageGenerationItem`.
 */

const SAVED_PATH = "/workspace/project/.codex/images/lighthouse.png";
const MEGABYTE = 1_048_576;
/** The generated image as Codex carries it inline: a megabyte of base64. */
const INLINE_IMAGE = "iVBORw0KGgo".padEnd(MEGABYTE, "A");

test("a generated image is shown by the path Codex saved it to, and none of its inline bytes reach Desktop", async () => {
  const server = oneTurnCodex();
  const world = await openCodexWorld([server]);
  world.stdin.push(userLine("u-1", "Draw a lighthouse"));
  await waitUntil(() => server.calls.some((call) => call.method === "turn/start"), "the turn started");

  const image = {
    type: "imageGeneration",
    id: "image-1",
    revisedPrompt: "A lighthouse at dusk",
    failure: null,
    generationId: null,
  };
  notifyStep(server, "item/started", { ...image, status: "inProgress", result: "" });
  notifyStep(server, "item/completed", {
    ...image,
    status: "completed",
    savedPath: SAVED_PATH,
    result: INLINE_IMAGE,
  });
  notifyFrom(server, "turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
  await waitUntil(() => resultsOf(world).length === 1, "the turn's result");
  world.stdin.end();
  await world.running;

  const shown = JSON.stringify(world.emitted);
  expect(shown).toContain("codex_imageGeneration");
  expect(shown).toContain(SAVED_PATH);
  expect(shown).not.toContain("iVBORw0KGgo");
  expect(shown.length).toBeLessThan(INLINE_IMAGE.length);
});
