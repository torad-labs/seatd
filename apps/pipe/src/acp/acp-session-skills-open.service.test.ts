import { expect, test } from "bun:test";
import {
  AUDIT_DISCOVERY,
  appendedPromptOf,
  blocksOfPrompt,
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
  startSkillsWorld,
  userLine,
  userTurnIn,
} from "./_acp-skills-scene.ts";
import type { DiscoveredSkills, JsonRecord } from "./acp.types.ts";
import { arrayField, stringField } from "./acp-json.policy.ts";

/*
 * Behavior tests for skills when an `agy` session opens, ported from Splice's DesktopSkillsTest and AcpSkillsTest:
 * Desktop is offered `agy`'s commands with the discovered ones, the local skill index rides `session/new` alone
 * and only when `agy` advertises a native append, and a resume appends nothing, since `agy` keeps the append the
 * session was born with. What a typed skill becomes is in `acp-session-skills.service.test.ts`.
 */

test("initialize and system/init offer agy's commands with the discovered ones, and a new session carries the index", async () => {
  const agy = createSkillsAgy({ hello: helloWithAppend(true), rosterOnOpen: [GOAL_NATIVE] });
  const world = startSkillsWorld({ agy, discoveries: [AUDIT_DISCOVERY] });
  const reply = await initializeSkills(world);
  await finishSkills(world);

  const rows = new Map(commandRowsOf(reply).map((row) => [stringField(row, "name"), row]));
  expect(stringField(rows.get("goal"), "description")).toBe("Agy native goal");
  expect(stringField(rows.get("audit"), "description")).toBe("Run an audit in depth");
  expect(stringField(rows.get("audit"), "argumentHint")).toBe("[--mode skill]");
  expect(stringField(rows.get("harden"), "description")).toBe("Adversarial audit");
  expect(stringField(rows.get("eli"), "description")).toBe("Ask for help");
  const init = world.harness.emitted.find((line) => line.type === "system" && line.subtype === "init");
  const slash = arrayField(init, "slash_commands");
  const skills = arrayField(init, "skills");
  expect(["goal", "audit", "harden", "eli"].every((name) => slash.includes(name))).toBe(true);
  expect(["audit", "harden", "goal"].every((name) => skills.includes(name))).toBe(true);
  expect(skills).not.toContain("eli");
  // With nothing else to append, the new session's append is the index itself.
  expect(appendedPromptOf(callsOf(agy, "session/new")[0])).toBe(INDEX_TEXT);
  expect(callsOf(agy, "session/resume")).toHaveLength(0);
});

test("the index follows the bridge's append on a new session, and a resume appends nothing at all", async () => {
  const fresh = createSkillsAgy({ hello: helloWithAppend(true) });
  const freshWorld = startSkillsWorld({ agy: fresh, discoveries: [AUDIT_DISCOVERY], claudeMemory: MEMORY });
  await initializeSkills(freshWorld);
  const freshAppend = appendedPromptOf(callsOf(fresh, "session/new")[0]) ?? "";
  await finishSkills(freshWorld);
  expect(freshAppend).toContain("Remember this.");
  expect(freshAppend.indexOf("Remember this.")).toBeLessThan(freshAppend.indexOf(INDEX_HEADER));
  expect(freshAppend.endsWith(INDEX_TEXT)).toBe(true);

  const resumed = createSkillsAgy({ hello: helloWithAppend(true) });
  const resumedWorld = startSkillsWorld({
    agy: resumed,
    argv: RESUME_ARGV,
    discoveries: [AUDIT_DISCOVERY],
    claudeMemory: MEMORY,
  });
  await initializeSkills(resumedWorld);
  const [resumeCall] = callsOf(resumed, "session/resume");
  await finishSkills(resumedWorld);
  expect(callsOf(resumed, "session/new")).toHaveLength(0);
  // agy adds a resume's append to what the session already holds, so the append (memory and index alike) the
  // session was born with persists untouched; the resume carries no append of its own.
  expect(resumeCall).not.toHaveProperty("_meta");
});

test("a refused resume falls back to a new session, and only that new session carries the index", async () => {
  const agy = createSkillsAgy({ hello: helloWithAppend(true), isResumeAccepted: false });
  const world = startSkillsWorld({
    agy,
    argv: RESUME_ARGV,
    discoveries: [AUDIT_DISCOVERY],
    claudeMemory: MEMORY,
  });
  await initializeSkills(world);
  await finishSkills(world);
  expect(callsOf(agy, "session/resume")[0]).not.toHaveProperty("_meta");
  expect(appendedPromptOf(callsOf(agy, "session/new")[0]) ?? "").toContain(INDEX_TEXT);
});

test("when agy offers no native append, the index is not sent by meta or by prompt", async () => {
  const hellos: readonly JsonRecord[] = [{}, helloWithAppend(false), helloWithAppend("true")];
  for (const hello of hellos) {
    const agy = createSkillsAgy({ hello, rosterOnOpen: [] });
    const world = startSkillsWorld({ agy, discoveries: [AUDIT_DISCOVERY] });
    await initializeSkills(world);
    await userTurnIn(world, userLine("u-1", "First question"));
    await finishSkills(world);
    expect(callsOf(agy, "session/new")[0]).not.toHaveProperty("_meta");
    expect(JSON.stringify(promptCallsOf(agy))).not.toContain(INDEX_HEADER);
  }
});

test("a skill only the model can choose rides the index but is not offered or expandable by typing", async () => {
  const discovery: DiscoveredSkills = {
    commands: [{ name: "audit", description: "Run an audit in depth", hint: "", body: "Audit." }],
    skillNames: ["audit"],
    index: `${INDEX_HEADER}\n- hidden: Hidden helper (/s/hidden/SKILL.md)`,
  };
  const agy = createSkillsAgy({ hello: helloWithAppend(true), rosterOnOpen: [] });
  const world = startSkillsWorld({ agy, discoveries: [discovery] });
  const reply = await initializeSkills(world);
  await userTurnIn(world, userLine("u-1", "/hidden go"));
  await finishSkills(world);
  expect(appendedPromptOf(callsOf(agy, "session/new")[0])).toContain("- hidden: Hidden helper");
  expect(commandRowsOf(reply).map((row) => stringField(row, "name"))).not.toContain("hidden");
  expect(blocksOfPrompt(promptCallsOf(agy)[0])).toEqual([{ type: "text", text: "/hidden go" }]);
});
