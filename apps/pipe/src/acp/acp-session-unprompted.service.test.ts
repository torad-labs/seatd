import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import {
  allowed,
  askedOfDesktop,
  BY_PERSON,
  BY_SETTINGS,
  callsAllowed,
  commandCall,
  end,
  refused,
  startCall,
  startSession,
  turn,
  type World,
} from "./_acp-permission-scene.ts";
import { reply } from "./_acp-start-approval.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";

/*
 * What `agy` is answered without asking Desktop: yes to every command in bypass, no in dontAsk, and neither once
 * Desktop has set another mode. `agy` decides nothing on its own, so the mode Desktop sets last is the one that holds.
 */

const COMMANDS = ["first", "second", "third", "fourth"].map((step) => commandCall(`make ${step}`));
const THIRD = 3;
const FOURTH = 4;

async function setMode(world: World, mode: string): Promise<void> {
  world.stdin.push(controlLine(mode, { subtype: "set_permission_mode", mode }));
  await waitUntil(() => findControlReply(world.emitted, mode) !== undefined, "the mode's answer");
}

/** The calls Desktop was asked about, by `agy`'s id for each. */
function callsAsked(world: World): readonly unknown[] {
  return askedOfDesktop(world.emitted).map((ask) => ask.tool_use_id);
}

/** The first card Desktop was sent. */
function cardOf(world: World): JsonRecord | undefined {
  return world.emitted.find((line) => recordField(line, "request")?.subtype === "can_use_tool");
}

test("switching from dontAsk to bypass changes refusal to approval without prompting Desktop", async () => {
  const world = startSession("dontAsk", COMMANDS);
  try {
    await turn(world, 1);
    await setMode(world, "bypassPermissions");
    await turn(world, 2);
    expect(world.answers).toEqual([refused(1, BY_SETTINGS), allowed(2)]);
    expect(callsAsked(world)).toEqual([]);
  } finally {
    await end(world);
  }
});

test("leaving bypass restores prompts, also in acceptEdits, and dontAsk refuses", async () => {
  const world = startSession("bypassPermissions", COMMANDS);
  try {
    await turn(world, 1);
    await setMode(world, "default");
    await turn(world, 2);
    await setMode(world, "acceptEdits");
    await turn(world, THIRD);
    await setMode(world, "dontAsk");
    await turn(world, FOURTH);
    expect(world.answers[0]).toEqual(allowed(1));
    expect(callsAsked(world)).toEqual(["call-2", "call-3"]);
    expect(callsAllowed(world)).toEqual(["call-1"]);
    expect(world.answers.at(-1)).toEqual(refused(FOURTH, BY_SETTINGS));
  } finally {
    await end(world);
  }
});

test("Desktop can deny an explicit session place even when ordinary tool permissions are bypassed", async () => {
  const world = startSession("bypassPermissions", [startCall("/other")], { isHeld: true });
  try {
    await turn(world, 1);
    const [ask] = askedOfDesktop(world.emitted);
    expect(ask).toMatchObject(
      wireObject([
        ["tool_name", "mcp__ccd_session__start_session"],
        ["input", { cwd: "/other" }],
      ]),
    );
    expect(world.answers).toEqual([]);
    world.stdin.push(reply(cardOf(world), { behavior: "deny", message: "The user refused this place" }));
    await waitUntil(() => world.answers.length > 0, "agy's answer");
    expect(world.answers).toEqual([refused(1, BY_PERSON)]);
  } finally {
    await end(world);
  }
});

test.each(["changed", "malformed", "unchanged", "wrong ID"])("ordinary approval: %s", async (edit) => {
  const world = startSession("default", COMMANDS, { isHeld: true });
  try {
    await turn(world, 1);
    const card = cardOf(world);
    const original = recordField(recordField(card, "request"), "input");
    let updatedInput: JsonValue = null;
    let expected = refused(1, BY_PERSON);
    if (edit === "changed") {
      updatedInput = { ...original, command: "different" };
    } else if (edit === "unchanged") {
      updatedInput = { ...original };
      expected = allowed(1);
    }
    let toolUseId = "call-1";
    if (edit === "wrong ID") {
      updatedInput = { ...original };
      toolUseId = "different";
    }
    const decision = wireObject([
      ["behavior", "allow"],
      ["updatedInput", updatedInput],
      ["toolUseID", toolUseId],
    ]);
    world.stdin.push(reply(card, decision));
    await waitUntil(() => world.answers.length > 0, "agy's answer");
    expect(world.answers).toEqual([expected]);
  } finally {
    await end(world);
  }
});
