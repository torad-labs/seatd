import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import {
  askedOfDesktop,
  CWD,
  commandCall,
  end,
  LINK,
  readCall,
  selected,
  startCall,
  startSession,
  turn,
  write,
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
    expect(world.answers).toEqual([{ id: 1, result: selected("allow") }]);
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
    expect(world.answers).toEqual([
      { id: 1, result: selected("reject") },
      { id: 2, result: selected("allow") },
    ]);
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
    // A card still open when its turn ends is cancelled to agy; only what was decided without one counts here.
    const decided = world.answers.filter(
      (answer) => recordField(answer.result, "outcome")?.outcome !== "cancelled",
    );
    expect(decided).toEqual([
      { id: 1, result: selected("allow") },
      { id: 4, result: selected("allow") },
    ]);
    expect(askedOfDesktop(world.emitted).map((ask) => ask.tool_use_id)).toEqual(["call-2", "call-3"]);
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
    expect(world.answers).toEqual([{ id: 1, result: selected("allow") }]);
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
    expect(world.answers).toEqual([{ id: 1, result: selected("allow") }]);
  } finally {
    await end(world);
  }
});
