import { expect, test } from "bun:test";
import { disabledNamesOfManifestBytes } from "./acp-skill-manifest.policy.ts";

/*
 * Behavior tests for the Desktop skills plugin's manifest, ported from Splice's SkillCatalogTest manifest cases:
 * names taken from `name`, `id` or `skillId`, and one malformed entry leaving every plugin skill enabled.
 */

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function disabledOf(text: string): ReadonlySet<string> | undefined {
  return disabledNamesOfManifestBytes(bytesOf(text));
}

test("disables by id, skillId and name, keeping every name an entry carries", () => {
  const manifest = JSON.stringify({
    skills: [
      { id: "by-id", enabled: false },
      { skillId: "by-skill-id", name: "A display name", enabled: false },
      { name: "by-name", enabled: false },
      { skillId: "visible", name: "A visible skill", enabled: true },
    ],
  });
  expect(disabledOf(manifest)).toEqual(new Set(["by-id", "by-skill-id", "A display name", "by-name"]));
});

test("an entry without an enabled flag, and an empty list, disable nothing", () => {
  expect(disabledOf(JSON.stringify({ skills: [{ name: "listed" }] }))).toEqual(new Set());
  expect(disabledOf('{"skills":[]}')).toEqual(new Set());
});

test("a blank name is ignored while a name with spaces is kept as written", () => {
  const manifest = JSON.stringify({
    skills: [{ name: "  ", id: "kept", skillId: " spaced ", enabled: false }],
  });
  expect(disabledOf(manifest)).toEqual(new Set(["kept", " spaced "]));
});

test("one malformed entry makes the whole manifest malformed", () => {
  expect(disabledOf('{"skills":[{"name":"visible","enabled":false},{"enabled":"invalid"}]}')).toBeUndefined();
  expect(disabledOf('{"skills":[{"name":"x","enabled":null}]}')).toBeUndefined();
  expect(disabledOf('{"skills":[{"name":"x","enabled":0}]}')).toBeUndefined();
  expect(disabledOf('{"skills":["not-an-object"]}')).toBeUndefined();
  expect(disabledOf('{"skills":[{}]}')).toBeUndefined();
});

test("bytes that are not the manifest shape are malformed", () => {
  expect(disabledOf("[]")).toBeUndefined();
  expect(disabledOf('{"skills":{}}')).toBeUndefined();
  expect(disabledOf("not json")).toBeUndefined();
  const invalidByte = 0xff;
  const openBrace = 0x7b;
  expect(disabledNamesOfManifestBytes(new Uint8Array([invalidByte, openBrace]))).toBeUndefined();
  const overBound = 600_000;
  expect(disabledOf(JSON.stringify({ skills: [], pad: "x".repeat(overBound) }))).toBeUndefined();
});
