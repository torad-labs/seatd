import { expect, test } from "bun:test";
import {
  AUDIT_DISCOVERY,
  blocksOfPrompt,
  briefGivenTo,
  callsOf,
  commandRowsOf,
  createSkillsAgy,
  finishSkills,
  INDEX_HEADER,
  INDEX_TEXT,
  initializeSkills,
  MEMORY,
  promptCallsOf,
  RESUME_ARGV,
  reloadSkillsIn,
  replyBodyOf,
  skillIndexIn,
  startSkillsWorld,
  userLine,
  userTurnIn,
} from "./_acp-skills-scene.ts";
import { arrayField, stringField } from "./acp-json.policy.ts";

/*
 * Behavior tests for skills when an `agy` session opens, ported from Splice's DesktopSkillsTest and AcpSkillsTest:
 * Desktop is offered the skills and commands discovered on disk, and the local skill index closes the session's brief,
 * a new conversation's and a resumed one's alike. What a typed skill becomes is in
 * `acp-session-skills.service.test.ts`.
 */

const OPEN_METHODS = new Set(["open", "reopen"]);

test("a cold reload and initialization agree on local skills; only the agent sees their expansion", async () => {
  const agy = createSkillsAgy();
  const world = startSkillsWorld({ agy, discoveries: [AUDIT_DISCOVERY] });
  const cold = await reloadSkillsIn(world);
  expect(replyBodyOf(cold)?.skills).toContainEqual({
    name: "audit",
    description: "Run an audit in depth",
    argumentHint: "[--mode skill]",
  });
  expect(agy.calls).toHaveLength(0);
  const reply = await initializeSkills(world);
  await userTurnIn(world, userLine("u-1", "/audit src/a.kt"));
  await userTurnIn(world, userLine("u-2", "/unknown ship it"));
  await finishSkills(world);

  const commands = commandRowsOf(reply);
  const names = ["audit", "harden", "eli", "goal"];
  expect(commands.map((row) => stringField(row, "name"))).toEqual(names);
  const rows = new Map(commands.map((row) => [stringField(row, "name"), row]));
  expect(stringField(rows.get("audit"), "description")).toBe("Run an audit in depth");
  expect(stringField(rows.get("audit"), "argumentHint")).toBe("[--mode skill]");
  expect(stringField(rows.get("eli"), "description")).toBe("Ask for help");
  const init = world.harness.emitted.find((line) => line.type === "system" && line.subtype === "init");
  expect(arrayField(init, "slash_commands")).toEqual(names);
  expect(arrayField(init, "skills")).toEqual(["audit", "harden", "goal"]);
  expect(blocksOfPrompt(promptCallsOf(agy)[0])).toEqual([
    {
      type: "text",
      text: "<command-name>/audit</command-name>\n<command-args>src/a.kt</command-args>\nBase directory for this skill: /home/user/.claude/skills/audit\n\nAudit src/a.kt carefully. AUDIT-BODY-TOKEN",
    },
  ]);
  expect(blocksOfPrompt(promptCallsOf(agy)[1])).toEqual([{ type: "text", text: "/unknown ship it" }]);
  const replays = world.harness.emitted.filter((line) => line.type === "user" && line.isReplay === true);
  expect(JSON.stringify(replays)).toContain("/audit src/a.kt");
  expect(JSON.stringify(world.harness.emitted)).not.toContain("AUDIT-BODY-TOKEN");
  expect(JSON.stringify(world.harness.transcriptLines)).toContain("/audit src/a.kt");
  expect(JSON.stringify(world.harness.transcriptLines)).not.toContain("AUDIT-BODY-TOKEN");
  expect(skillIndexIn(briefGivenTo(agy))).toBe(INDEX_TEXT);
});

test("the index closes the brief, after the person's memory, in a new conversation and a resumed one alike", async () => {
  const fresh = createSkillsAgy();
  const freshWorld = startSkillsWorld({ agy: fresh, discoveries: [AUDIT_DISCOVERY], claudeMemory: MEMORY });
  await initializeSkills(freshWorld);
  const freshBrief = briefGivenTo(fresh) ?? "";
  await finishSkills(freshWorld);
  expect(callsOf(fresh, "open")).toHaveLength(1);
  expect(freshBrief).toContain("Remember this.");
  expect(freshBrief.indexOf("Remember this.")).toBeLessThan(freshBrief.indexOf(INDEX_HEADER));
  expect(freshBrief.endsWith(INDEX_TEXT)).toBe(true);

  const resumed = createSkillsAgy();
  const resumedWorld = startSkillsWorld({
    agy: resumed,
    argv: RESUME_ARGV,
    discoveries: [AUDIT_DISCOVERY],
    claudeMemory: MEMORY,
  });
  await initializeSkills(resumedWorld);
  await finishSkills(resumedWorld);
  expect(callsOf(resumed, "open")).toHaveLength(0);
  expect(callsOf(resumed, "reopen")).toHaveLength(1);
  expect(briefGivenTo(resumed)).toBe(freshBrief);
});

test("a refused resume falls back to a new conversation, which is given the brief", async () => {
  const agy = createSkillsAgy({ isResumeAccepted: false });
  const world = startSkillsWorld({
    agy,
    argv: RESUME_ARGV,
    discoveries: [AUDIT_DISCOVERY],
    claudeMemory: MEMORY,
  });
  await initializeSkills(world);
  await finishSkills(world);
  const opens = agy.calls.map((call) => call.method).filter((method) => OPEN_METHODS.has(method));
  expect(opens).toEqual(["reopen", "open"]);
  expect(briefGivenTo(agy) ?? "").toContain(INDEX_TEXT);
});
