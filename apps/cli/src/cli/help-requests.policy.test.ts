import { expect, test } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { parseRespawn } from "@seatd/protocol/verb-respawn";
import { parseSpawn } from "@seatd/protocol/verbs-spawn-labels";
import { PLAIN_LOOK } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { examplesOf } from "./help-examples.policy.ts";
import { helpCommandJson } from "./help-json.policy.ts";
import { helpBlock } from "./help-pages.policy.ts";

/*
 * A stdin command's page shows what goes in request.json, and the request it shows is one the daemon
 * takes: it passes the protocol's own parser for the verb, with an absolute folder where one is named.
 */

/** A folder the daemon takes for a spawn: an absolute path. */
const ABSOLUTE_PATH = /^\//u;

function printedRequest(command: "spawn" | "respawn" | "legacy"): JsonObject {
  const lines = helpBlock(command, PLAIN_LOOK).map(plainText);
  const at = lines.indexOf("Request (request.json)");
  if (at < 0) {
    throw new Error(`no request on the ${command} page`);
  }
  const request: JsonValue = JSON.parse(lines[at + 1] ?? "");
  if (!isJsonObjectValue(request)) {
    throw new Error(`not an object on the ${command} page`);
  }
  return request;
}

test("request.json copied off each page agrees with machine help and passes the protocol parser", () => {
  expect(examplesOf("spawn")[0]).toEqual({ text: "seatd spawn < request.json", argv: ["spawn"] });
  const spawn = printedRequest("spawn");
  const respawn = printedRequest("respawn");
  const legacy = printedRequest("legacy");
  expect(helpCommandJson("spawn").requestExample).toEqual(spawn);
  expect(helpCommandJson("respawn").requestExample).toEqual(respawn);
  expect(helpCommandJson("legacy").requestExample).toEqual(legacy);
  expect(Object.hasOwn(helpCommandJson("status"), "requestExample")).toBe(false);
  const parsed = parseSpawn(spawn);
  expect(parsed).toMatchObject({ ok: true, value: { seat: "demo", provider: "bash" } });
  expect(parsed.ok && ABSOLUTE_PATH.test(parsed.value.workDir)).toBe(true);
  expect(parseRespawn(respawn)).toMatchObject({ ok: true, value: { seat: "demo", argv: ["bash", "-l"] } });
  expect(legacy).toEqual({ args: ["list-sessions"] });
});
