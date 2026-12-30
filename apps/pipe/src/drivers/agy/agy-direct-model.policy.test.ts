import { expect, test } from "bun:test";
import { resolvePicker } from "./agy-direct-model.policy.ts";
import { agyRosterOf } from "./agy-roster.policy.ts";

test("resolve the Desktop launch alias including context tier only against offered ids", () => {
  const listed = agyRosterOf("gemini-4-neon-low\tGemini Neon (Low)\ngemini-4-carbon-low\tGemini Carbon (Low)");
  const prefix = "claude-antigravity--";
  expect(resolvePicker(prefix+"gem-4-neon[1m]", prefix, listed)).toBe("gemini-4-neon");
  expect(resolvePicker(prefix+"gem-4-carbon", prefix, listed)).toBe("gemini-4-carbon");
  expect(()=>resolvePicker(prefix+"gem-4-unknown", prefix, listed)).toThrow();
  expect(()=>resolvePicker("other--gem-4-neon", prefix, listed)).toThrow();
});

test("direct registration validates distinct launch sources before any tool starts", async () => {
  const {DirectTools}=await import("./agy-direct-tools.adapter.ts");
  const scope={names:["Review"],manifests:{}};
  const host=new DirectTools();
  const local=JSON.stringify({mcpServers:{Local:{command:"never-executed"}}});
  expect(host.valid(scope,[local])).toBe(true);
  expect(host.valid(scope,[local,local])).toBe(false);
  expect(host.valid(scope,[JSON.stringify({mcpServers:{Review:{command:"not-run"}}})])).toBe(false);
  expect(host.valid(scope,[JSON.stringify({mcpServers:{Other:{type:"sdk"}}})])).toBe(false);
  expect(host.valid(scope,[JSON.stringify({mcpServers:"invalid"})])).toBe(false);
  expect(host.folder).toBeUndefined();
});
