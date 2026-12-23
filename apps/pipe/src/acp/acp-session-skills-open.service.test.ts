import { expect, test } from "bun:test";
import {
  AUDIT_DISCOVERY,
  appendedPromptOf,
  blocksOfPrompt,
  briefGivenTo,
  callsOf,
  commandRowsOf,
  createSkillsAgy,
  finishSkills,
  GOAL_NATIVE,
  helloWithAppend,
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
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, stringField } from "./acp-json.policy.ts";

/*
 * Behavior tests for skills when an `agy` session opens, ported from Splice's DesktopSkillsTest and AcpSkillsTest:
 * Desktop is offered `agy`'s commands with the discovered ones, and the local skill index closes the session's
 * brief: given on a resume when `agy` advertises a native append (a new session's and a resumed one's alike), and
 * with the first prompt when it does not. What a typed skill becomes is in `acp-session-skills.service.test.ts`.
 */

const OPEN_METHODS = new Set(["session/new", "session/resume"]);

const WITH_SHADOWED_HARDEN: typeof AUDIT_DISCOVERY = {
  ...AUDIT_DISCOVERY,
  commands: [...AUDIT_DISCOVERY.commands, { name: "harden", description: "lower precedence", hint: "" }],
};

test("a cold reload and initialization agree on local skills; only the agent sees their expansion", async () => {
  const agy = createSkillsAgy({ hello: helloWithAppend(true), rosterOnOpen: [GOAL_NATIVE] });
  const world = startSkillsWorld({ agy, discoveries: [WITH_SHADOWED_HARDEN] });
  const cold = await reloadSkillsIn(world);
  expect(replyBodyOf(cold)?.skills).toContainEqual({
    name: "audit",
    description: "Run an audit in depth",
    argumentHint: "[--mode skill]",
  });
  expect(agy.calls).toHaveLength(0);
  const reply = await initializeSkills(world);
  await userTurnIn(world, userLine("u-1", "/audit src/a.kt"));
  await userTurnIn(world, userLine("u-2", "/goal ship it"));
  await finishSkills(world);

  const commands = commandRowsOf(reply);
  const names = ["goal", "audit", "harden", "eli"];
  expect(commands.map((row) => stringField(row, "name"))).toEqual(names);
  const rows = new Map(commands.map((row) => [stringField(row, "name"), row]));
  expect(stringField(rows.get("goal"), "description")).toBe("Agy native goal");
  expect(stringField(rows.get("audit"), "description")).toBe("Run an audit in depth");
  expect(stringField(rows.get("audit"), "argumentHint")).toBe("[--mode skill]");
  expect(stringField(rows.get("harden"), "description")).toBe("Adversarial audit");
  expect(stringField(rows.get("eli"), "description")).toBe("Ask for help");
  const init = world.harness.emitted.find((line) => line.type === "system" && line.subtype === "init");
  const slash = arrayField(init, "slash_commands");
  const skills = arrayField(init, "skills");
  expect(slash).toEqual(names);
  expect(skills).toEqual(["audit", "harden", "goal"]);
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
  expect(callsOf(agy, "session/new")).toHaveLength(1);
  // A new session is made with no append, which agy would keep for good, and is given the brief on a resume.
  expect(callsOf(agy, "session/new")[0]).not.toHaveProperty("_meta");
  expect(callsOf(agy, "session/resume")).toHaveLength(1);
  expect(skillIndexIn(briefGivenTo(agy))).toBe(INDEX_TEXT);
});

test("the index closes the brief, after the person's memory, on a new session and on a resume alike", async () => {
  const fresh = createSkillsAgy({ hello: helloWithAppend(true) });
  const freshWorld = startSkillsWorld({ agy: fresh, discoveries: [AUDIT_DISCOVERY], claudeMemory: MEMORY });
  await initializeSkills(freshWorld);
  const freshBrief = briefGivenTo(fresh) ?? "";
  await finishSkills(freshWorld);
  expect(freshBrief).toContain("Remember this.");
  expect(freshBrief.indexOf("Remember this.")).toBeLessThan(freshBrief.indexOf(INDEX_HEADER));
  expect(freshBrief.endsWith(INDEX_TEXT)).toBe(true);

  const resumed = createSkillsAgy({ hello: helloWithAppend(true) });
  const resumedWorld = startSkillsWorld({
    agy: resumed,
    argv: RESUME_ARGV,
    discoveries: [AUDIT_DISCOVERY],
    claudeMemory: MEMORY,
  });
  await initializeSkills(resumedWorld);
  const resumeCalls = callsOf(resumed, "session/resume");
  await finishSkills(resumedWorld);
  expect(callsOf(resumed, "session/new")).toHaveLength(0);
  // A resume that carries no append clears the one agy held, so the one resume carries the whole brief again.
  expect(resumeCalls).toHaveLength(1);
  expect(appendedPromptOf(resumeCalls[0])).toBe(freshBrief);
});

test("a refused resume falls back to a new session, which is then given the brief", async () => {
  const agy = createSkillsAgy({ hello: helloWithAppend(true), isResumeAccepted: false });
  const world = startSkillsWorld({
    agy,
    argv: RESUME_ARGV,
    discoveries: [AUDIT_DISCOVERY],
    claudeMemory: MEMORY,
  });
  await initializeSkills(world);
  await finishSkills(world);
  const opens = agy.calls.map((call) => call.method).filter((method) => OPEN_METHODS.has(method));
  expect(opens).toEqual(["session/resume", "session/new", "session/resume"]);
  expect(callsOf(agy, "session/new")[0]).not.toHaveProperty("_meta");
  expect(briefGivenTo(agy) ?? "").toContain(INDEX_TEXT);
});

test("when agy offers no native append, the index reaches it with its first prompt and no later one", async () => {
  const hellos: readonly JsonRecord[] = [{}, helloWithAppend(false), helloWithAppend("true")];
  for (const hello of hellos) {
    const agy = createSkillsAgy({ hello, rosterOnOpen: [] });
    const world = startSkillsWorld({ agy, discoveries: [AUDIT_DISCOVERY] });
    await initializeSkills(world);
    await userTurnIn(world, userLine("u-1", "First question"));
    await userTurnIn(world, userLine("u-2", "Second question"));
    await finishSkills(world);
    expect(callsOf(agy, "session/new")[0]).not.toHaveProperty("_meta");
    expect(callsOf(agy, "session/resume")).toHaveLength(0);
    const [first, second] = promptCallsOf(agy).map((call) => JSON.stringify(call));
    expect(first).toContain(INDEX_HEADER);
    expect(first).toContain("First question");
    expect(second).not.toContain(INDEX_HEADER);
  }
});
