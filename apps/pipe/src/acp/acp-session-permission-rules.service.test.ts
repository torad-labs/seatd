import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import {
  allowed,
  askedOfDesktop,
  BY_SETTINGS,
  CWD,
  callsAllowed,
  commandCall,
  end,
  LINK,
  readCall,
  refused,
  startCall,
  startSession,
  turn,
  write,
  writeCall,
} from "./_acp-permission-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";

/*
 * Desktop's permission rules and folder grants at work on `agy`'s permission requests (#135): a call they allow is
 * answered yes with no card, one they deny is answered no with no card, one they ask for, or say nothing of, is asked of
 * Desktop as before, and each write replaces the one before (`_acp-permission-scene.ts`).
 */

test("an allowed command runs with no card, and the same command chained to another is asked", async () => {
  const world = startSession("default", [
    commandCall("git status --short"),
    commandCall("git status; rm -rf ~"),
  ]);
  try {
    await write(world, "w-1", { allow: ["Bash(git status:*)"] });
    await turn(world, 1);
    await turn(world, 2);
    expect(world.answers).toEqual([allowed(1)]);
    expect(askedOfDesktop(world.emitted).map((ask) => ask.tool_use_id)).toEqual(["call-2"]);
  } finally {
    await end(world);
  }
});

test("a denied command is refused with no card, even where the mode allows everything", async () => {
  const world = startSession("bypassPermissions", [commandCall("ls && rm -rf build"), commandCall("ls")]);
  try {
    await write(world, "w-1", { deny: ["Bash(rm:*)"] });
    await turn(world, 1);
    await turn(world, 2);
    expect(world.answers).toEqual([refused(1, BY_SETTINGS), allowed(2)]);
    expect(askedOfDesktop(world.emitted)).toEqual([]);
  } finally {
    await end(world);
  }
});

test("an ask rule is asked of Desktop as a rule's ask, even where the mode allows everything", async () => {
  const world = startSession("bypassPermissions", [commandCall("ls")]);
  try {
    await write(world, "w-1", { allow: ["Bash"], ask: ["Bash"] });
    await turn(world, 1);
    expect(world.answers).toEqual([]);
    const [ask] = askedOfDesktop(world.emitted);
    expect(ask).toMatchObject(
      wireObject([
        ["decision_reason_type", "rule"],
        ["matched_ask_rule", { source: "flagSettings" }],
      ]),
    );
  } finally {
    await end(world);
  }
});

test("a read in a granted folder runs with no card; one in a lookalike folder or through a link out is asked", async () => {
  const calls = [
    readCall("/data/granted/notes.md"),
    readCall("/data/granted-not/notes.md"),
    readCall(`${LINK}/passwd`),
    readCall(`${CWD}/src/a.ts`),
  ];
  const world = startSession("default", calls);
  try {
    await write(world, "w-1", { additionalDirectories: ["/data/granted"] });
    for (const [index] of calls.entries()) {
      await turn(world, index + 1);
    }
    // A card still open when its turn ends is refused to agy as unanswered; only what ran counts here.
    expect(callsAllowed(world)).toEqual(["call-1", "call-4"]);
    expect(askedOfDesktop(world.emitted).map((ask) => ask.tool_use_id)).toEqual(["call-2", "call-3"]);
  } finally {
    await end(world);
  }
});

test("agy reads the pictures the person attached with no card, and nothing beside them", async () => {
  const world = startSession("default", [readCall("/images/1.png"), readCall("/images/../settings.json")]);
  try {
    await turn(world, 1);
    await turn(world, 2);
    expect(callsAllowed(world)).toEqual(["call-1"]);
    expect(askedOfDesktop(world.emitted).map((ask) => ask.tool_use_id)).toEqual(["call-2"]);
  } finally {
    await end(world);
  }
});

test("a write in a granted folder runs with no card where the mode accepts edits; one outside them is asked", async () => {
  const calls = [
    writeCall("/data/granted/notes.md"),
    writeCall("/home/zq/.bashrc"),
    writeCall(`${LINK}/a.md`),
  ];
  const world = startSession("acceptEdits", calls);
  try {
    await write(world, "w-1", { additionalDirectories: ["/data/granted"] });
    for (const [index] of calls.entries()) {
      await turn(world, index + 1);
    }
    expect(callsAllowed(world)).toEqual(["call-1"]);
    expect(askedOfDesktop(world.emitted).map((ask) => ask.tool_use_id)).toEqual(["call-2", "call-3"]);
  } finally {
    await end(world);
  }
});

test("an edit in the working directory runs with no card in auto mode, but for one agy would load a hook from", async () => {
  const world = startSession("auto", [writeCall(`${CWD}/a.ts`), writeCall(`${CWD}/.agents/hooks.json`)]);
  try {
    await turn(world, 1);
    await turn(world, 2);
    expect(callsAllowed(world)).toEqual(["call-1"]);
    expect(askedOfDesktop(world.emitted).map((ask) => ask.tool_use_id)).toEqual(["call-2"]);
  } finally {
    await end(world);
  }
});

test("a later write replaces the one before: an allow it leaves out is withdrawn at once", async () => {
  const world = startSession("default", [commandCall("npm test"), commandCall("npm test")]);
  try {
    await write(world, "w-1", { allow: ["Bash(npm test)"] });
    await turn(world, 1);
    await write(world, "w-2", { deny: ["WebFetch"] });
    await turn(world, 2);
    expect(world.answers).toEqual([allowed(1)]);
    expect(askedOfDesktop(world.emitted).map((ask) => ask.tool_use_id)).toEqual(["call-2"]);
  } finally {
    await end(world);
  }
});

test("no rule grants a launch place: an allow of the launch tool still asks Desktop", async () => {
  const world = startSession("bypassPermissions", [startCall("/other")]);
  try {
    await write(world, "w-1", { allow: [START_SESSION, "mcp__ccd_session"] });
    await turn(world, 1);
    expect(world.answers).toEqual([]);
    expect(askedOfDesktop(world.emitted).map((ask) => ask.tool_name)).toEqual([START_SESSION]);
  } finally {
    await end(world);
  }
});

test("a write refused whole leaves the rules before it in force", async () => {
  const world = startSession("default", [commandCall("npm test")]);
  try {
    await write(world, "w-1", { allow: ["Bash(npm test)"] });
    world.stdin.push(
      controlLine("w-2", {
        subtype: "apply_flag_settings",
        settings: { permissions: { allow: ["Read(./x)"] } },
      }),
    );
    await waitUntil(() => findControlReply(world.emitted, "w-2") !== undefined, "the refused write's answer");
    expect(recordField(findControlReply(world.emitted, "w-2"), "response")?.subtype).toBe("error");
    await turn(world, 1);
    expect(world.answers).toEqual([allowed(1)]);
  } finally {
    await end(world);
  }
});
