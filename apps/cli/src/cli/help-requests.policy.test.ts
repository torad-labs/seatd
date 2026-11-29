import { expect, test } from "bun:test";
import { parseRespawn } from "@seatd/protocol/verb-respawn";
import { parseSpawn } from "@seatd/protocol/verbs-spawn-labels";
import { PLAIN_LOOK } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { helpCommandJson } from "./help-json.policy.ts";
import { helpBlock } from "./help-pages.policy.ts";
import { requestExampleOf } from "./help-requests.policy.ts";

/*
 * A stdin command's page shows what goes in request.json, and the request it shows is one the daemon
 * takes: it passes the protocol's own parser for the verb, with an absolute folder where one is named.
 */

/** A folder the daemon takes for a spawn: an absolute path. */
const ABSOLUTE_PATH = /^\//u;

test("the spawn request passes the daemon's spawn parser, with an absolute folder", () => {
  const parsed = parseSpawn(requestExampleOf("spawn"));
  expect(parsed).toMatchObject({ ok: true, value: { seat: "demo", provider: "bash" } });
  expect(parsed.ok && ABSOLUTE_PATH.test(parsed.value.workDir)).toBe(true);
});

test("the respawn request passes the daemon's respawn parser", () => {
  expect(parseRespawn(requestExampleOf("respawn"))).toMatchObject({
    ok: true,
    value: { seat: "demo", argv: ["bash", "-l"] },
  });
});

test("the legacy request names its tmux arguments as an array of strings", () => {
  expect(requestExampleOf("legacy")).toEqual({ args: ["list-sessions"] });
});

test("the page and the JSON entry carry the same request, and a command that reads none carries none", () => {
  for (const command of ["spawn", "respawn", "legacy"] as const) {
    const request = requestExampleOf(command);
    const page = helpBlock(command, PLAIN_LOOK).map(plainText).join("\n");
    expect(page).toContain("Request (request.json)");
    expect(page).toContain(`  ${JSON.stringify(request)}`);
    expect(helpCommandJson(command).requestExample).toEqual(request);
  }
  expect(requestExampleOf("status")).toBeUndefined();
  expect(Object.hasOwn(helpCommandJson("status"), "requestExample")).toBe(false);
});
