import { expect, test } from "bun:test";
import { loseAgy, NEON } from "./_acp-adopt-helpers.ts";
import { type AgyStart, scriptedAgy, startingWith, turnResults, userLine } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * A permission mode chosen once `agy` ended, as the person at Desktop's mode picker sees it. The mode is the session's
 * from then on and is answered as taken: no `agy` is started for it on its own. The next message starts `agy` and runs
 * in that mode; that `agy` could not be started when the mode was chosen leaves nothing behind to fail it.
 */

const COULD_NOT_START = "agy could not be started";

test("a mode chosen once agy ended is the next message's, though no agy could start then", async () => {
  const first = scriptedAgy();
  const next = scriptedAgy();
  const starting: { canStart: boolean } = { canStart: true };
  const pending: AgyStart[] = [first, next];
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const deps = startingWith(harness, (): AgyStart => {
    if (!starting.canStart) {
      return { reason: COULD_NOT_START };
    }
    return pending.shift() ?? next;
  });
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  await loseAgy(harness, first);
  starting.canStart = false;
  stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "plan" }));
  await waitUntil(
    () => findControlReply(harness.emitted, "mode-1") !== undefined,
    "the mode change's answer",
  );
  starting.canStart = true;
  stdin.push(userLine("u-1"));
  await waitUntil(() => turnResults(harness.emitted).length > 0, "the message's result");
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "mode-1")).toMatchObject({ response: { subtype: "success" } });
  expect(turnResults(harness.emitted).map((line) => line.is_error)).toEqual([false]);
  expect(next.calls.find((call) => call.method === "prompt")?.params.isPlan).toBe(true);
});
