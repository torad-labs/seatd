import type { AcpSessionDeps, SdkBridgeHandle, SdkBridgeOptions } from "./acp.types.ts";
import { isJsonRecord } from "./acp-json.policy.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";
import { OWNED_SCHEDULE_SERVER } from "./acp-owned-schedule-mcp.service.ts";

/*
 * The schedules a scene's session runs itself (`acp-owned-schedules.service.ts`): the session's own connector over
 * its real bridge, armed as `agy` arms one, by a call of the connector's tool. The clock is the one edge: no timer of
 * the scene ever fires, so a schedule armed here runs until its session ends.
 */

interface SceneSchedules {
  /** What a session is given so that it runs schedules itself. */
  readonly deps: Pick<AcpSessionDeps, "ownedScheduleClock" | "startSdkBridge">;
  /** Arms a schedule as `agy` does, once the session has opened its bridge. */
  arm(prompt: string): Promise<void>;
}

function sceneSchedules(): SceneSchedules {
  let bridge: SdkBridgeHandle | undefined;
  return {
    deps: {
      ownedScheduleClock: { now: (): number => 0, armAt: (): (() => void) => (): void => undefined },
      startSdkBridge: async (options: SdkBridgeOptions): Promise<SdkBridgeHandle> => {
        bridge = await startSdkMcpBridge(options);
        return bridge;
      },
    },
    arm: async (prompt: string): Promise<void> => {
      if (bridge === undefined) {
        throw new Error("the session has opened no bridge");
      }
      const call = { name: "schedule", arguments: { delaySeconds: 1, prompt } };
      const response = await fetch(`${bridge.urlPrefix}/${OWNED_SCHEDULE_SERVER}`, {
        method: "POST",
        headers: { authorization: `Bearer ${bridge.token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: call }),
      });
      const reply: unknown = await response.json();
      if (!(response.ok && isJsonRecord(reply)) || reply.result === undefined) {
        throw new Error("the session's scheduler did not take the schedule");
      }
    },
  };
}

export { sceneSchedules };
