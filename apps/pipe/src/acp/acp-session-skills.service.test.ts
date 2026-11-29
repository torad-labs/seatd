import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import {
  AUDIT_DISCOVERY,
  appendedPromptOf,
  blocksOfPrompt,
  callsOf,
  createSkillsAgy,
  finishSkills,
  GOAL_NATIVE,
  helloWithAppend,
  INDEX_TEXT,
  initializeSkills,
  promptCallsOf,
  reloadSkillsIn,
  replyBodyOf,
  startSkillsWorld,
  userLine,
  userTurnIn,
} from "./_acp-skills-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, DiscoveredSkills } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * Behavior tests for typed skills in a running session, ported from Splice's DesktopSkillsTest and AcpSkillsTest:
 * a typed skill expands for `agy` behind the roster gate while Desktop and the transcript keep what was typed,
 * attachments around it stay attached, and `reload_skills` re-reads the disk (mid-turn and before `initialize`
 * alike). What `session/new` carries is in `acp-session-skills-open.service.test.ts`.
 */

// A reply that comes inline arrives within a few polls; one queued behind the turn never does.
const MID_TURN_TRIES = 500;

test("a typed skill expands for agy while Desktop and the transcript keep what was typed; agy's own name stays raw", async () => {
  const agy = createSkillsAgy({ hello: helloWithAppend(true), rosterOnOpen: [GOAL_NATIVE] });
  const world = startSkillsWorld({ agy, discoveries: [AUDIT_DISCOVERY] });
  await initializeSkills(world);
  await userTurnIn(world, userLine("u-1", "/audit src/a.kt"));
  await userTurnIn(world, userLine("u-2", "/goal ship it"));
  await finishSkills(world);

  expect(blocksOfPrompt(promptCallsOf(agy)[0])).toEqual([
    {
      type: "text",
      text: "<command-name>/audit</command-name>\n<command-args>src/a.kt</command-args>\nBase directory for this skill: /home/user/.claude/skills/audit\n\nAudit src/a.kt carefully. AUDIT-BODY-TOKEN",
    },
  ]);
  expect(blocksOfPrompt(promptCallsOf(agy)[1])).toEqual([{ type: "text", text: "/goal ship it" }]);
  const replays = world.harness.emitted.filter((line) => line.type === "user" && line.isReplay === true);
  expect(JSON.stringify(replays)).toContain("/audit src/a.kt");
  expect(JSON.stringify(world.harness.emitted)).not.toContain("AUDIT-BODY-TOKEN");
  expect(JSON.stringify(world.harness.transcriptLines)).toContain("/audit src/a.kt");
  expect(JSON.stringify(world.harness.transcriptLines)).not.toContain("AUDIT-BODY-TOKEN");
});

test("an attached image stays attached while the text after it expands", async () => {
  const discovery: DiscoveredSkills = {
    commands: [{ name: "deploy", description: "Deploy", hint: "", body: "Ship it." }],
    skillNames: [],
  };
  const agy = createSkillsAgy({
    hello: helloWithAppend(true, { canTakeImages: true }),
    rosterOnOpen: [],
  });
  const world = startSkillsWorld({ agy, discoveries: [discovery] });
  await initializeSkills(world);
  const image = {
    type: "image",
    source: wireObject([
      ["type", "base64"],
      ["media_type", "image/jpeg"],
      ["data", "/9j/"],
    ]),
  };
  await userTurnIn(world, userLine("u-1", [image, { type: "text", text: "/deploy prod" }]));
  await finishSkills(world);
  expect(blocksOfPrompt(promptCallsOf(agy)[0])).toEqual([
    { type: "image", mimeType: "image/jpeg", data: "/9j/" },
    {
      type: "text",
      text: "<command-name>/deploy</command-name>\n<command-args>prod</command-args>\n\nShip it.\n\nARGUMENTS: prod",
    },
  ]);
});

const DEPLOY_EXPANSION =
  "<command-name>/deploy</command-name>\n<command-args>prod</command-args>\n\nShip it.\n\nARGUMENTS: prod";

test("a document attached before the typed skill stays attached while the skill expands", async () => {
  const discovery: DiscoveredSkills = {
    commands: [{ name: "deploy", description: "Deploy", hint: "", body: "Ship it." }],
    skillNames: [],
  };
  const agy = createSkillsAgy({ hello: helloWithAppend(true), rosterOnOpen: [] });
  const world = startSkillsWorld({ agy, discoveries: [discovery] });
  await initializeSkills(world);
  const document = { type: "document", source: { type: "text", data: "Release notes" } };
  await userTurnIn(world, userLine("u-1", [document, { type: "text", text: "/deploy prod" }]));
  await finishSkills(world);
  expect(blocksOfPrompt(promptCallsOf(agy)[0])).toEqual([
    { type: "text", text: "[Attached document]\nRelease notes" },
    { type: "text", text: DEPLOY_EXPANSION },
  ]);
});

test("an image this agy cannot take comes first as a note while the skill after it still expands", async () => {
  const discovery: DiscoveredSkills = {
    commands: [{ name: "deploy", description: "Deploy", hint: "", body: "Ship it." }],
    skillNames: [],
  };
  const agy = createSkillsAgy({ hello: helloWithAppend(true), rosterOnOpen: [] });
  const world = startSkillsWorld({ agy, discoveries: [discovery] });
  await initializeSkills(world);
  const image = {
    type: "image",
    source: wireObject([
      ["type", "base64"],
      ["media_type", "image/jpeg"],
      ["data", "/9j/"],
    ]),
  };
  await userTurnIn(world, userLine("u-1", [image, { type: "text", text: "/deploy prod" }]));
  await finishSkills(world);
  expect(blocksOfPrompt(promptCallsOf(agy)[0])).toEqual([
    {
      type: "text",
      text: "[The user attached an image (image/jpeg) in Claude Desktop; this agent could not be given it. Ask for it as text if you need it.]",
    },
    { type: "text", text: DEPLOY_EXPANSION },
  ]);
});

test("nothing expands before agy announces its roster, and a non-list announcement announces nothing", async () => {
  const agy = createSkillsAgy({
    hello: helloWithAppend(true),
    rostersOnPrompts: [[{ name: "compact", description: "agy compact" }]],
  });
  const world = startSkillsWorld({ agy, discoveries: [AUDIT_DISCOVERY] });
  await initializeSkills(world);
  await userTurnIn(world, userLine("u-1", "/goal first"));
  await userTurnIn(world, userLine("u-2", "/goal second"));
  await finishSkills(world);
  expect(blocksOfPrompt(promptCallsOf(agy)[0])).toEqual([{ type: "text", text: "/goal first" }]);
  expect(JSON.stringify(blocksOfPrompt(promptCallsOf(agy)[1]))).toContain("Local goal for second.");

  const odd = createSkillsAgy({ hello: helloWithAppend(true), rosterOnOpen: "not-a-list" });
  const oddWorld = startSkillsWorld({ agy: odd, discoveries: [AUDIT_DISCOVERY] });
  await initializeSkills(oddWorld);
  await userTurnIn(oddWorld, userLine("u-1", "/goal first"));
  await finishSkills(oddWorld);
  expect(blocksOfPrompt(promptCallsOf(odd)[0])).toEqual([{ type: "text", text: "/goal first" }]);
});

test("reload_skills answers the freshly read typed commands agy does not offer, and the new skill then expands", async () => {
  const freshDiscovery: DiscoveredSkills = {
    commands: [
      { name: "fresh", description: "Fresh skill", hint: "<when>", body: "Do the fresh thing." },
      { name: "goal", description: "Local shadowed goal", hint: "", body: "Local goal." },
    ],
    skillNames: ["fresh"],
  };
  const agy = createSkillsAgy({ hello: helloWithAppend(true), rosterOnOpen: [GOAL_NATIVE] });
  const world = startSkillsWorld({ agy, discoveries: [AUDIT_DISCOVERY, freshDiscovery] });
  await initializeSkills(world);
  const reply = await reloadSkillsIn(world);
  await userTurnIn(world, userLine("u-1", "/fresh now"));
  await finishSkills(world);
  expect(replyBodyOf(reply)?.skills).toEqual([
    { name: "fresh", description: "Fresh skill", argumentHint: "<when>" },
  ]);
  expect(JSON.stringify(blocksOfPrompt(promptCallsOf(agy)[0]))).toContain(
    "Do the fresh thing.\\n\\nARGUMENTS: now",
  );
});

test("reload_skills sent mid-turn is answered inline, and the turn behind it is not held back", async () => {
  const freshDiscovery: DiscoveredSkills = {
    commands: [{ name: "fresh", description: "Fresh skill", hint: "<when>", body: "Do the fresh thing." }],
    skillNames: ["fresh"],
  };
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSkillsAgy({ hello: helloWithAppend(true), rosterOnOpen: [GOAL_NATIVE], firstPrompt });
  const world = startSkillsWorld({ agy, discoveries: [AUDIT_DISCOVERY, freshDiscovery] });
  await initializeSkills(world);
  world.stdin.push(userLine("u-1", "First question"));
  await waitUntil(() => promptCallsOf(agy).length === 1);
  world.stdin.push(controlLine("reload-mid", { subtype: "reload_skills" }));
  world.stdin.push(userLine("u-2", "Follow-up question"));
  let reloadedMidTurn = false;
  for (let tries = 0; tries < MID_TURN_TRIES && !reloadedMidTurn; tries += 1) {
    reloadedMidTurn = findControlReply(world.harness.emitted, "reload-mid") !== undefined;
    if (!reloadedMidTurn) {
      await Bun.sleep(1);
    }
  }
  const reply = findControlReply(world.harness.emitted, "reload-mid");
  firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => promptCallsOf(agy).length === 2);
  await finishSkills(world);

  expect(reloadedMidTurn).toBe(true);
  expect(replyBodyOf(reply)?.skills).toEqual([
    { name: "fresh", description: "Fresh skill", argumentHint: "<when>" },
  ]);
  expect(JSON.stringify(blocksOfPrompt(promptCallsOf(agy)[1]))).toContain("Follow-up question");
});

test("reload_skills before initialize lists the local skills without opening agy, and initialize then opens with them", async () => {
  const agy = createSkillsAgy({ hello: helloWithAppend(true), rosterOnOpen: [] });
  const world = startSkillsWorld({ agy, discoveries: [AUDIT_DISCOVERY] });
  const reply = await reloadSkillsIn(world);
  expect(replyBodyOf(reply)?.skills).toEqual(
    expect.arrayContaining([
      { name: "audit", description: "Run an audit in depth", argumentHint: "[--mode skill]" },
    ]),
  );
  expect(agy.calls).toHaveLength(0);
  await initializeSkills(world);
  await finishSkills(world);
  expect(callsOf(agy, "session/new")).toHaveLength(1);
  expect(appendedPromptOf(callsOf(agy, "session/new")[0])).toBe(INDEX_TEXT);
});
