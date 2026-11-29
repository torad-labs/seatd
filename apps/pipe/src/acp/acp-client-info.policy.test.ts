import { expect, test } from "bun:test";
import manifest from "../../package.json" with { type: "json" };
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  ROSTER_RESULT,
} from "./_acp-fake.ts";
import { BRIDGE_NAME, BRIDGE_VERSION, bridgeClientInfoOf } from "./acp-client-info.policy.ts";
import { recordField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * The bridge names itself honestly when it opens an agent: its own program name and the version in
 * `apps/pipe/package.json`, never another client's name or a made-up version (doc 37 §7.1).
 */

test("clientInfo carries the bridge's own name and its package version", () => {
  expect(BRIDGE_VERSION).toBe(manifest.version);
  expect(bridgeClientInfoOf({ hasTitle: false })).toEqual({ name: "seatd-pipe", version: manifest.version });
  expect(bridgeClientInfoOf({ hasTitle: true })).toEqual({
    name: BRIDGE_NAME,
    title: BRIDGE_NAME,
    version: manifest.version,
  });
});

test("agy's initialize is told the bridge's name and package version", async () => {
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.end();
  await running;

  const hello = agy.calls.find((call) => call.method === "initialize");
  expect(recordField(hello?.params, "clientInfo")).toEqual({ name: "seatd-pipe", version: manifest.version });
});
