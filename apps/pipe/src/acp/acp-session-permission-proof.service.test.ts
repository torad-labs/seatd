import { expect, test } from "bun:test";
import { findControlReply } from "./_acp-fake.ts";
import {
  askedOfDesktop,
  BY_PERSON,
  CWD,
  callsAllowed,
  commandCall,
  end,
  readCall,
  refused,
  startSession,
  turn,
  write,
} from "./_acp-permission-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";

/*
 * What Desktop's permission rules refuse a whole session long (#135): a card `agy`'s own call does not name is never
 * allowed by a rule, and a deny Desktop writes while a card is open refuses the call even when Desktop approves it.
 */

function cardOf(
  world: { readonly emitted: readonly JsonRecord[] },
  toolUseId: string,
): JsonRecord | undefined {
  return world.emitted.find((line) => stringField(recordField(line, "request"), "tool_use_id") === toolUseId);
}

test("a call agy names nothing of, titled as a read, is asked of Desktop rather than allowed", async () => {
  const titled = { kind: "other", title: "Read", rawInput: { path: `${CWD}/a.ts` } };
  const world = startSession("default", [titled]);
  try {
    await write(world, "w-1", { allow: ["Read"] });
    await turn(world, 1);
    expect(askedOfDesktop(world.emitted).map((ask) => ask.tool_name)).toEqual(["Read"]);
    expect(callsAllowed(world)).toEqual([]);
  } finally {
    await end(world);
  }
});

/** Desktop's answer to the card of `toolUseId`. */
function answerCard(world: ReturnType<typeof startSession>, toolUseId: string, answer: JsonRecord): void {
  const card = cardOf(world, toolUseId);
  world.stdin.push({
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", card?.request_id ?? ""],
      ["response", answer],
    ]),
  });
}

test("what the person says as they refuse a call is what agy is told of it", async () => {
  const world = startSession("default", [commandCall("rm -rf build")], { isHeld: true });
  try {
    await turn(world, 1);
    answerCard(world, "call-1", { behavior: "deny", message: "Remove dist instead." });
    await waitUntil(() => world.answers.length > 0, "agy's answer");
    expect(world.answers).toEqual([refused(1, "Remove dist instead.")]);
  } finally {
    await end(world);
  }
});

test("a deny written while a card is open refuses the call Desktop then approves", async () => {
  const world = startSession("default", [commandCall("rm -rf build")], { isHeld: true });
  try {
    await turn(world, 1);
    await write(world, "w-1", { deny: ["Bash(rm:*)"] });
    answerCard(world, "call-1", { behavior: "allow" });
    await waitUntil(() => world.answers.length > 0, "agy's answer");
    expect(world.answers).toEqual([refused(1, BY_PERSON)]);
    expect(findControlReply(world.emitted, "w-1")).toBeDefined();
  } finally {
    await end(world);
  }
});

test("a launch deny written while a location-free launch card is open refuses the launch Desktop then approves", async () => {
  const launch = {
    name: "call_mcp_tool",
    rawInput: wireObject([
      ["ServerName", "ccd_session"],
      ["ToolName", "start_session"],
      ["Arguments", { prompt: "Look at the logs" }],
    ]),
  };
  const world = startSession("default", [launch], { isHeld: true });
  try {
    await turn(world, 1);
    await write(world, "w-1", { deny: [START_SESSION] });
    const card = cardOf(world, "call-1");
    world.stdin.push({
      type: "control_response",
      response: wireObject([
        ["subtype", "success"],
        ["request_id", card?.request_id ?? ""],
        ["response", { behavior: "allow" }],
      ]),
    });
    await waitUntil(() => world.answers.length > 0, "agy's answer");
    expect(world.answers).toEqual([refused(1, BY_PERSON)]);
  } finally {
    await end(world);
  }
});

test("a launch folder is bound at the first write taken: a later write does not grant it where its link moved", async () => {
  const links = new Map([["/work/launched", "/work/first-place"]]);
  const placeOf = (path: string): string | undefined => {
    const target = links.get("/work/launched");
    if (target !== undefined && (path === "/work/launched" || path.startsWith("/work/launched/"))) {
      return `${target}${path.slice("/work/launched".length)}`;
    }
    return path;
  };
  const calls = [readCall("/work/launched/a.md"), readCall("/work/launched/b.md")];
  const world = startSession("default", calls, { placeOf, args: ["--add-dir", "/work/launched"] });
  try {
    await write(world, "w-1", { deny: ["WebFetch"] });
    await turn(world, 1);
    links.set("/work/launched", "/etc");
    await write(world, "w-2", { deny: ["WebSearch"] });
    await turn(world, 2);
    expect(callsAllowed(world)).toEqual(["call-1"]);
    expect(askedOfDesktop(world.emitted).map((ask) => ask.tool_use_id)).toEqual(["call-2"]);
  } finally {
    await end(world);
  }
});
