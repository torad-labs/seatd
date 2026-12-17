import { expect, test } from "bun:test";
import { controlLine } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import { notify, startTurn } from "./_codex-compaction-world.ts";

test("an interrupt acknowledged before turn/start is sent to Codex once Codex starts the turn", async () => {
  const world = await startTurn(() => undefined, { isStartHeld: true });
  world.stdin.push(controlLine("stop-early", { subtype: "interrupt" }));
  await waitUntil(() =>
    world.emitted.some(
      (line) => line.type === "control_response" && JSON.stringify(line).includes("stop-early"),
    ),
  );
  world.answerTurnStart();
  await waitUntil(() => world.codex.calls.some((call) => call.method === "turn/interrupt"));
  const sent = world.codex.calls.find((call) => call.method === "turn/interrupt");
  expect(sent?.params).toEqual({ threadId: "thread-codex-1", turnId: "turn-1" });
  notify(world, "turn/completed", { turn: { id: "turn-1", status: "interrupted" } });
  await waitUntil(() => world.emitted.some((line) => line.type === "result"));
  world.stdin.end();
  await world.running;
});
