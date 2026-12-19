import { expect, test } from "bun:test";
import { scriptedAgy, startingInTurn } from "./_acp-config-scene.ts";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import type { SdkBridgeHandle } from "./acp-sdk-bridge.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Regression test for a cleanup in `finally` that throws persistently during a failed adoption:
 * the bridge's `resetSessions` throws, and the original adoption error still surfaces, not the cleanup's.
 */

const NEON = "claude-antigravity--gem-4-neon";
const ARGON = "claude-antigravity--gem-4-argon";
const RESYNC_BOOM = "mode resync transport failed";

function refusedWith(words: string): JsonRecord {
  return { response: { subtype: "error", error: expect.stringContaining(words) } };
}

/** An `agy` that resumes held to `openHeld`, then throws `RESYNC_BOOM` on `set_mode plan` during post-open resync. */
function throwingOnPlanAgy(openHeld: Promise<void>): ReturnType<typeof createFakeAgy> {
  return createFakeAgy(async (method, params): Promise<AcpAnswer> => {
    if (method === "session/new" || method === "session/resume") {
      await openHeld;
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/set_mode" && params.modeId === "plan") {
      throw new Error(RESYNC_BOOM);
    }
    return { kind: "result", result: {} };
  });
}

/** Ends `agy` and waits until the session tells Desktop it lost the connection. */
async function loseAgy(
  harness: ReturnType<typeof createSessionHarness>,
  agy: { closeIncoming(): void },
): Promise<void> {
  agy.closeIncoming();
  await waitUntil(
    () =>
      harness.emitted.some((line) => stringField(line, "content")?.includes("closed unexpectedly") === true),
    "the session telling Desktop it lost agy",
  );
}

test("a bridge reset that throws persistently during a failed adoption does not replace the original adoption error", async () => {
  const opened = Promise.withResolvers<void>();
  const first = scriptedAgy();
  const second = throwingOnPlanAgy(opened.promise);
  const third = scriptedAgy();
  const harness = createSessionHarness({
    argv: [`--model=${NEON}`],
    agy: first,
    // Desktop's SDK server starts the bridge at initialize; its resetSessions throws persistently.
  });
  const deps = {
    ...startingInTurn(harness, [first, second, third]),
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
  await waitUntil(() => second.calls.some((call) => call.method === "session/resume"), "second open");
  stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "plan" }));
  await waitUntil(() => findControlReply(harness.emitted, "mode-1") !== undefined);
  opened.resolve();
  await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "model-1")).toMatchObject(refusedWith(RESYNC_BOOM));
});
