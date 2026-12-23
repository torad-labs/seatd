import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import {
  AUDIT_DISCOVERY,
  blocksOfPrompt,
  createSkillsAgy,
  finishSkills,
  GOAL_NATIVE,
  helloWithAppend,
  initializeSkills,
  promptCallsOf,
  RESUME_ARGV,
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
 * attachments stay attached, and a mid-turn `reload_skills` re-reads the disk. Pre-initialization reload and
 * what the opening brief carries are in `acp-session-skills-open.service.test.ts`.
 */

// A reply that comes inline arrives within a few polls; one queued behind the turn never does.
const MID_TURN_TRIES = 500;

const DEPLOY: DiscoveredSkills = {
  commands: [{ name: "deploy", description: "Deploy", hint: "", body: "Ship it." }],
  skillNames: [],
};
const IMAGE = {
  type: "image",
  source: wireObject([
    ["type", "base64"],
    ["media_type", "image/jpeg"],
    ["data", "/9j/"],
  ]),
};

const DEPLOY_EXPANSION =
  "<command-name>/deploy</command-name>\n<command-args>prod</command-args>\n\nShip it.\n\nARGUMENTS: prod";

test("after a refused resume, a malformed roster enables no expansion; the real roster preserves attachment order", async () => {
  const agy = createSkillsAgy({
    hello: helloWithAppend(true, { canTakeImages: true }),
    isResumeAccepted: false,
    rosterOnOpen: "not-a-list",
    rostersOnPrompts: [[]],
  });
  const world = startSkillsWorld({ agy, argv: RESUME_ARGV, discoveries: [DEPLOY] });
  await initializeSkills(world);
  await userTurnIn(world, userLine("u-1", "/deploy prod"));
  const document = { type: "document", source: { type: "text", data: "Release notes" } };
  await userTurnIn(world, userLine("u-2", [IMAGE, document, { type: "text", text: "/deploy prod" }]));
  await finishSkills(world);
  expect(blocksOfPrompt(promptCallsOf(agy)[0])).toEqual([{ type: "text", text: "/deploy prod" }]);
  expect(blocksOfPrompt(promptCallsOf(agy)[1])).toEqual([
    { type: "image", mimeType: "image/jpeg", data: "/9j/" },
    { type: "text", text: "[Attached document]\nRelease notes" },
    { type: "text", text: DEPLOY_EXPANSION },
  ]);
});

test("before the first roster the skill stays raw; afterwards an unsupported image becomes a note ahead of it", async () => {
  const agy = createSkillsAgy({
    hello: helloWithAppend(true),
    rostersOnPrompts: [[{ name: "compact", description: "agy compact" }]],
  });
  const world = startSkillsWorld({ agy, discoveries: [DEPLOY] });
  await initializeSkills(world);
  await userTurnIn(world, userLine("u-1", "/deploy prod"));
  await userTurnIn(world, userLine("u-2", [IMAGE, { type: "text", text: "/deploy prod" }]));
  await finishSkills(world);
  expect(blocksOfPrompt(promptCallsOf(agy)[0])).toEqual([{ type: "text", text: "/deploy prod" }]);
  expect(blocksOfPrompt(promptCallsOf(agy)[1])).toEqual([
    {
      type: "text",
      text: "[The user attached an image (image/jpeg) in Claude Desktop; this agent could not be given it. Ask for it as text if you need it.]",
    },
    { type: "text", text: DEPLOY_EXPANSION },
  ]);
});

test("after a denied reload the old catalog works until a mid-turn reload refreshes just the queued turn", async () => {
  const freshDiscovery: DiscoveredSkills = {
    commands: [
      { name: "fresh", description: "Fresh skill", hint: "<when>", body: "Do the fresh thing." },
      { name: "goal", description: "Local shadowed goal", hint: "", body: "Local goal." },
    ],
    skillNames: ["fresh"],
  };
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSkillsAgy({ hello: helloWithAppend(true), rosterOnOpen: [GOAL_NATIVE], firstPrompt });
  const permissions: { canRead: boolean } = { canRead: true };
  let catalog = AUDIT_DISCOVERY;
  const world = startSkillsWorld({
    agy,
    discoverSkills: () => {
      if (!permissions.canRead) {
        return Promise.reject(new Error("permission denied"));
      }
      return Promise.resolve(catalog);
    },
  });
  await initializeSkills(world);
  permissions.canRead = false;
  expect(await reloadSkillsIn(world, "reload-fail")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining("permission denied") },
  });
  world.stdin.push(userLine("u-1", "/audit src"));
  await waitUntil(() => promptCallsOf(agy).length === 1);
  expect(JSON.stringify(promptCallsOf(agy)[0])).toContain("Audit src carefully.");
  permissions.canRead = true;
  catalog = freshDiscovery;
  world.stdin.push(controlLine("reload-mid", { subtype: "reload_skills" }));
  world.stdin.push(userLine("u-2", "/fresh now"));
  let reloadedMidTurn = false;
  for (let tries = 0; tries < MID_TURN_TRIES && !reloadedMidTurn; tries += 1) {
    reloadedMidTurn = findControlReply(world.harness.emitted, "reload-mid") !== undefined;
    if (!reloadedMidTurn) {
      await Bun.sleep(1);
    }
  }
  const reply = findControlReply(world.harness.emitted, "reload-mid");
  firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => world.harness.emitted.filter((line) => line.type === "result").length === 2);
  await userTurnIn(world, userLine("u-3", "Anything else?"));
  await finishSkills(world);

  expect(reloadedMidTurn).toBe(true);
  expect(replyBodyOf(reply)?.skills).toEqual([
    { name: "fresh", description: "Fresh skill", argumentHint: "<when>" },
  ]);
  const followUp = JSON.stringify(blocksOfPrompt(promptCallsOf(agy)[1]));
  expect(followUp).toContain("<skills_refreshed>");
  expect(followUp).toContain("Available local skills: fresh.");
  expect(JSON.stringify(promptCallsOf(agy)[2])).not.toContain("<skills_refreshed>");
  expect(followUp).toContain("Do the fresh thing.\\n\\nARGUMENTS: now");
});
