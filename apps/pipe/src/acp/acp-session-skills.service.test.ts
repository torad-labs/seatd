import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import {
  AUDIT_DISCOVERY,
  blocksOfPrompt,
  createSkillsAgy,
  finishSkills,
  initializeSkills,
  promptCallsOf,
  reloadSkillsIn,
  replyBodyOf,
  startSkillsWorld,
  userLine,
  userTurnIn,
} from "./_acp-skills-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, DiscoveredSkills } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * Behavior tests for typed skills in a running session, ported from Splice's DesktopSkillsTest and AcpSkillsTest:
 * attachments stay attached, and a mid-turn `reload_skills` re-reads the disk. Pre-initialization reload and
 * what the opening brief carries are in `acp-session-skills-open.service.test.ts`.
 */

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

test("a skill typed beside attachments expands where it was typed, and they keep their places", async () => {
  const agy = createSkillsAgy();
  const world = startSkillsWorld({ agy, discoveries: [DEPLOY] });
  await initializeSkills(world);
  const document = { type: "document", source: { type: "text", data: "Release notes" } };
  await userTurnIn(world, userLine("u-1", [IMAGE, document, { type: "text", text: "/deploy prod" }]));
  await finishSkills(world);
  expect(blocksOfPrompt(promptCallsOf(agy)[0])).toEqual([
    { type: "text", text: expect.stringContaining("/attached/1.jpeg") },
    { type: "text", text: expect.stringContaining("[Attached document]\nRelease notes") },
    { type: "text", text: DEPLOY_EXPANSION },
  ]);
});

test("after a denied reload the old catalog works until a mid-turn reload refreshes just the queued turn", async () => {
  const freshDiscovery: DiscoveredSkills = {
    commands: [{ name: "fresh", description: "Fresh skill", hint: "<when>", body: "Do the fresh thing." }],
    skillNames: ["fresh"],
  };
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSkillsAgy({ firstPrompt });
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
  world.stdin.push({ ...userLine("u-2", "/fresh now"), priority: "later" });
  // Answered while the turn is still open.
  await waitUntil(
    () => findControlReply(world.harness.emitted, "reload-mid") !== undefined,
    "the reload's answer",
  );
  const reply = findControlReply(world.harness.emitted, "reload-mid");
  firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => world.harness.emitted.filter((line) => line.type === "result").length === 2);
  await userTurnIn(world, userLine("u-3", "Anything else?"));
  await finishSkills(world);

  expect(replyBodyOf(reply)?.skills).toEqual([
    { name: "fresh", description: "Fresh skill", argumentHint: "<when>" },
  ]);
  const [, followUp, later] = promptCallsOf(agy);
  // What the reload found is told beside the message, never as the person's words.
  const told = JSON.stringify(followUp?.context);
  expect(told).toContain("<skills_refreshed>");
  expect(told).toContain("Available local skills: fresh.");
  expect(JSON.stringify(blocksOfPrompt(followUp))).toContain("Do the fresh thing.\\n\\nARGUMENTS: now");
  expect(JSON.stringify(blocksOfPrompt(followUp))).not.toContain("<skills_refreshed>");
  expect(JSON.stringify(later)).not.toContain("<skills_refreshed>");
});
