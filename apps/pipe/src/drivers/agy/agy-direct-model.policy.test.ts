import { expect, test } from "bun:test";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { decodeLine } from "./_desktop-stdio.adapter.ts";
import { resolvePicker } from "./agy-direct-model.policy.ts";
import { leftOutServers, registration } from "./agy-direct-tool-config.policy.ts";
import { agyRosterOf } from "./agy-roster.policy.ts";

test("resolve the Desktop launch alias including context tier only against offered ids", () => {
  const picker = decodeLine(
    encodeDesktop({
      type: "control_request",
      id: "alias",
      name: "set_model",
      payload: { model: "claude-antigravity--gem-4-neon[1m]" },
    }),
  );
  if (picker.kind !== "selectModel" || picker.model === undefined || picker.model === "") {
    throw new Error("No model address");
  }
  const listed = agyRosterOf(
    "gemini-4-neon-low\tGemini Neon (Low)\ngemini-4-carbon-low\tGemini Carbon (Low)",
  );
  const prefix = "claude-antigravity--";
  expect(resolvePicker(picker.model, prefix, listed)).toBe("gemini-4-neon");
  expect(resolvePicker(`${prefix}gem-4-carbon`, prefix, listed)).toBe("gemini-4-carbon");
  expect(() => resolvePicker(`${prefix}gem-4-unknown`, prefix, listed)).toThrow();
  expect(() => resolvePicker("other--gem-4-neon", prefix, listed)).toThrow();
});

test("a launch's servers are each registered once, and one that cannot be is named", () => {
  const open = decodeLine(
    encodeDesktop({
      type: "control_request",
      id: "opening",
      name: "initialize",
      payload: { sdkMcpServers: ["Review"] },
    }),
  );
  if (open.kind !== "open" || !open.tools) {
    throw new Error("Missing Desktop registration");
  }
  const scope = open.tools;
  const launchOf = (servers: unknown): string => JSON.stringify({ mcpServers: servers });
  const local = launchOf({ [wireNames.local]: { command: "never-executed" } });
  const clash = launchOf({ [wireNames.review]: { command: "not-run" } });
  expect(leftOutServers(scope, [local, local, clash])).toEqual([]);
  const { allNames, external } = registration(scope, [local, local, clash]);
  expect(allNames).toEqual(["Review", wireNames.local]);
  // Desktop serves the name it offered. The launch's program of the same name is not run in its place.
  expect(external.map((server) => server.name)).toEqual([wireNames.local]);
  const [unserved, ...others] = leftOutServers(scope, [
    launchOf({ [wireNames.other]: { type: "sdk" }, [wireNames.review]: { type: "sdk" } }),
  ]);
  expect(unserved).toContain(`"${wireNames.other}"`);
  expect(others).toEqual([]);
  expect(leftOutServers(scope, ["not a config"])).toHaveLength(1);
});
