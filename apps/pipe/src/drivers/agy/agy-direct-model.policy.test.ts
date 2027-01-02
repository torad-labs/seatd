import { expect, test } from "bun:test";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { decodeLine } from "./_desktop-stdio.adapter.ts";
import { resolvePicker } from "./agy-direct-model.policy.ts";
import { registration, validTools } from "./agy-direct-tool-config.policy.ts";
import { DirectTools } from "./agy-direct-tools.adapter.ts";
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

test("direct registration validates distinct launch sources before any tool starts", () => {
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
  const host = new DirectTools();
  const local = JSON.stringify({ mcpServers: { [wireNames.local]: { command: "never-executed" } } });
  const overlap = JSON.stringify({ mcpServers: { [wireNames.review]: { command: "not-run" } } });
  expect(validTools(scope, [local])).toBe(true);
  expect(validTools(scope, [local, local])).toBe(false);
  expect(validTools(scope, [overlap])).toBe(true);
  expect(registration(scope, [overlap]).external).toEqual([]);
  expect(registration(scope, [overlap]).sdkNames).toEqual(["Review"]);
  expect(validTools(scope, [JSON.stringify({ mcpServers: { [wireNames.other]: { type: "sdk" } } })])).toBe(
    false,
  );
  expect(validTools(scope, [JSON.stringify({ mcpServers: "invalid" })])).toBe(false);
  expect(host.folder).toBeUndefined();
});
