import { expect, test } from "bun:test";
import { ADOPTION_BOOM, ARGON, adoptingDeps, loseAgy, NEON, refusedWith } from "./_acp-adopt-helpers.ts";
import { scriptedAgy, startingInTurn } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { SdkBridgeHandle } from "./acp-sdk-bridge.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Regression test for a cleanup in `finally` that throws persistently during a failed adoption:
 * the bridge's `resetSessions` throws, and the original adoption error still surfaces, not the cleanup's.
 */

test("a bridge reset that throws persistently during a failed adoption does not replace the original adoption error", async () => {
  const first = scriptedAgy();
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const deps = {
    ...adoptingDeps(startingInTurn(harness, [first, scriptedAgy()]), { nth: 2 }),
    // Desktop's SDK server starts the bridge at initialize; its resetSessions throws persistently.
    startSdkBridge: async (): Promise<SdkBridgeHandle> => ({
      urlPrefix: "http://127.0.0.1:1/mcp",
      token: "test-bridge-token",
      close: (): void => undefined,
      resetSessions: (): void => {
        throw new Error("bridge reset exploded");
      },
    }),
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);

  stdin.push(
    controlLine("init-1", {
      subtype: "initialize",
      sdkMcpServers: ["qdesk"],
      sdkMcpServerManifests: { qdesk: { toolsListResult: { tools: [{ name: "keep_me" }] } } },
    }),
  );
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  await loseAgy(harness, first);
  stdin.push(controlLine("model-1", { subtype: "set_model", model: ARGON }));
  await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "model-1")).toMatchObject(refusedWith(ADOPTION_BOOM));
});
