import { expect, test } from "bun:test";
import { disabledNamesOfManifestBytes } from "./acp-skill-manifest.policy.ts";

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function disabledOf(text: string): ReadonlySet<string> | undefined {
  return disabledNamesOfManifestBytes(bytesOf(text));
}

test("only disabled entries contribute nonblank names, with their spacing intact", () => {
  expect(disabledOf('{"skills":[]}')).toEqual(new Set());
  const manifest = JSON.stringify({
    skills: [{ name: "listed" }, { name: "  ", id: "kept", skillId: " spaced ", enabled: false }],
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
