import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, DiscoveredSkills, JsonRecord, JsonValue } from "./acp.types.ts";
import type { MemoryFileText } from "./acp-context.types.ts";
import { arrayField, recordField, stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * The scene the session skills tests share: an `agy` whose `initialize` answer, command roster announcements and
 * resume verdict are scripted, a Desktop session over it with scripted skill discoveries, the discoveries and lines
 * the tests act on, and the readers they use (the open calls' appended system prompt, the prompts `agy` got,
 * control replies).
 */

const SESSION_NOT_FOUND = -32_004;
const MODEL_ARGV = ["--model=claude-antigravity--gem-4-neon"];
const EMPTY_DISCOVERY: DiscoveredSkills = { commands: [], skillNames: [] };

const INDEX_HEADER =
  "Local skills available (read the SKILL.md at the path when a task matches; do not load them otherwise):";
const INDEX_TEXT = `${INDEX_HEADER}\n- audit: Run an audit in depth (/home/user/.claude/skills/audit/SKILL.md)`;
const MEMORY: readonly MemoryFileText[] = [
  { path: "/home/user/.claude/CLAUDE.md", type: "User", text: "Remember this." },
];
const RESUME_ARGV = ["--resume=agy-sess-1", "--model=claude-antigravity--gem-4-neon"];
const GOAL_NATIVE: JsonRecord = { name: "goal", description: "Agy native goal", input: { hint: "<goal>" } };

const AUDIT_DISCOVERY: DiscoveredSkills = {
  commands: [
    {
      name: "audit",
      description: "Run an audit in depth",
      hint: "[--mode skill]",
      body: "Audit $ARGUMENTS carefully. AUDIT-BODY-TOKEN",
      folder: "/home/user/.claude/skills/audit",
    },
    { name: "harden", description: "Adversarial audit", hint: "", body: "Harden it.", folder: "/s/harden" },
    { name: "eli", description: "Ask for help", hint: "", body: "Ask." },
    {
      name: "goal",
      description: "Local shadowed goal",
      hint: "",
      body: "Local goal for $ARGUMENTS.",
      folder: "/home/user/.claude/skills/goal",
    },
  ],
  skillNames: ["audit", "harden", "goal"],
  index: INDEX_TEXT,
};

function replyBodyOf(reply: JsonRecord | undefined): JsonRecord | undefined {
  return recordField(recordField(reply, "response"), "response");
}

function commandRowsOf(reply: JsonRecord | undefined): readonly JsonRecord[] {
  const rows = replyBodyOf(reply)?.commands;
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows.filter((row): row is JsonRecord => typeof row === "object" && row !== null);
}

function userLine(uuid: string, content: JsonRecord["content"]): JsonRecord {
  return { type: "user", uuid, message: { role: "user", content } };
}

/** The ACP `initialize` result an `agy` that advertises `append` as its system-prompt capability gives. */
function helloWithAppend(append: JsonValue, options?: { readonly canTakeImages?: boolean }): JsonRecord {
  let promptCapabilities: JsonRecord = {};
  if (options?.canTakeImages === true) {
    promptCapabilities = { image: true };
  }
  return {
    protocolVersion: 1,
    agentCapabilities: {
      promptCapabilities,
      _meta: { antigravity: { tier: true, systemPrompt: { append } } },
    },
  };
}

function rosterUpdate(roster: JsonValue): JsonRecord {
  return updateEnvelope({ sessionUpdate: "available_commands_update", availableCommands: roster });
}

/**
 * An `agy` that answers the handshake from `hello`, announces `rosterOnOpen` as it opens when one is given, and
 * takes a resume unless told to refuse the conversation it is first asked to resume.
 */
interface SkillsAgyOptions {
  readonly hello: JsonRecord;
  readonly rosterOnOpen?: JsonValue;
  /** The roster announced during each prompt, first prompt first; a prompt with none here announces nothing. */
  readonly rostersOnPrompts?: readonly (JsonValue | undefined)[];
  readonly isResumeAccepted?: boolean;
  /** When given, the first prompt stays open until this is resolved, so a test can act mid-turn. */
  readonly firstPrompt?: PromiseWithResolvers<AcpAnswer>;
}

/** Opens the session (new or resumed), announcing the scripted roster on the way when one was given. */
function openAnswerOf(options: SkillsAgyOptions, self: FakeAgy): AcpAnswer {
  if (options.rosterOnOpen !== undefined) {
    self.emit(rosterUpdate(options.rosterOnOpen));
  }
  return { kind: "result", result: ROSTER_RESULT };
}

/** Ends the turn at once, or holds it when one was scripted open; a prompt may announce a roster before it. */
function promptAnswerOf(
  options: SkillsAgyOptions,
  scene: { readonly self: FakeAgy; readonly promptCount: number },
): AcpAnswer | Promise<AcpAnswer> {
  const roster = options.rostersOnPrompts?.[scene.promptCount - 1];
  if (roster !== undefined) {
    scene.self.emit(rosterUpdate(roster));
  }
  if (scene.promptCount === 1 && options.firstPrompt !== undefined) {
    return options.firstPrompt.promise;
  }
  return { kind: "result", result: { stopReason: "end_turn" } };
}

function createSkillsAgy(options: SkillsAgyOptions): FakeAgy {
  let prompts = 0;
  let hasNewSession = false;
  return createFakeAgy((method, _params, self) => {
    if (method === "initialize") {
      return { kind: "result", result: options.hello };
    }
    // `agy` refuses a conversation it does not hold, and takes a resume of one it has just made.
    if (method === "session/resume" && options.isResumeAccepted === false && !hasNewSession) {
      return { kind: "refused", code: SESSION_NOT_FOUND, message: "session not found" };
    }
    hasNewSession = hasNewSession || method === "session/new";
    if (method === "session/new" || method === "session/resume") {
      return openAnswerOf(options, self);
    }
    if (method === "session/prompt") {
      prompts += 1;
      return promptAnswerOf(options, { self, promptCount: prompts });
    }
    return { kind: "result", result: {} };
  });
}

interface SkillsWorld {
  readonly agy: FakeAgy;
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
}

/**
 * A Desktop session over `agy`. Each discovery pass reads `discoverSkills` when a test gives one (a real catalog
 * over folders it wrote), and otherwise hands out the next of `discoveries`, then keeps the last.
 */
function startSkillsWorld(options: {
  readonly agy: FakeAgy;
  readonly argv?: readonly string[] | undefined;
  readonly discoveries?: readonly DiscoveredSkills[] | undefined;
  readonly discoverSkills?: (() => Promise<DiscoveredSkills>) | undefined;
  readonly claudeMemory?: readonly MemoryFileText[] | undefined;
}): SkillsWorld {
  const harness = createSessionHarness({
    argv: options.argv ?? MODEL_ARGV,
    agy: options.agy,
    ...(options.claudeMemory !== undefined && { claudeMemory: options.claudeMemory }),
  });
  const discoveries = options.discoveries ?? [];
  let reads = 0;
  const scripted = (): Promise<DiscoveredSkills> => {
    const found = discoveries[Math.min(reads, discoveries.length - 1)] ?? EMPTY_DISCOVERY;
    reads += 1;
    return Promise.resolve(found);
  };
  const discoverSkills = options.discoverSkills ?? scripted;
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, discoverSkills }, stdin.iterable);
  return { agy: options.agy, harness, stdin, running };
}

function callsOf(agy: FakeAgy, method: string): readonly JsonRecord[] {
  return agy.calls.filter((call) => call.method === method).map((call) => call.params);
}

function promptCallsOf(agy: FakeAgy): readonly JsonRecord[] {
  return callsOf(agy, "session/prompt");
}

/** The system prompt a `session/new` or `session/resume` call appended, and what its `_meta` was at all. */
function appendedPromptOf(params: JsonRecord | undefined): string | undefined {
  const meta = recordField(params, "_meta");
  return stringField(recordField(recordField(meta, "antigravity"), "systemPrompt"), "append");
}

/** The brief `agy` holds: the append of the last `session/resume` that carried one. */
function briefGivenTo(agy: FakeAgy): string | undefined {
  return callsOf(agy, "session/resume")
    .map(appendedPromptOf)
    .findLast((append) => append !== undefined);
}

/** The local skill index in a brief, which closes it; empty when the brief names no skills. */
function skillIndexIn(brief: string | undefined): string {
  const at = brief?.indexOf(INDEX_HEADER) ?? -1;
  if (brief === undefined || at === -1) {
    return "";
  }
  return brief.slice(at);
}

function blocksOfPrompt(params: JsonRecord | undefined): readonly JsonValue[] {
  return arrayField(params, "prompt");
}

/** Sends Desktop's `initialize` and waits for its reply, which comes after `agy` has opened. */
async function initializeSkills(world: SkillsWorld, requestId = "init-1"): Promise<JsonRecord | undefined> {
  world.stdin.push(controlLine(requestId, { subtype: "initialize" }));
  await waitUntil(() => findControlReply(world.harness.emitted, requestId) !== undefined);
  return findControlReply(world.harness.emitted, requestId);
}

/** Sends `reload_skills` and waits for its reply. */
async function reloadSkillsIn(world: SkillsWorld, requestId = "reload-1"): Promise<JsonRecord | undefined> {
  world.stdin.push(controlLine(requestId, { subtype: "reload_skills" }));
  await waitUntil(() => findControlReply(world.harness.emitted, requestId) !== undefined);
  return findControlReply(world.harness.emitted, requestId);
}

function resultCountOf(world: SkillsWorld): number {
  return world.harness.emitted.filter((line) => line.type === "result").length;
}

/** Sends one user turn and waits until `agy` has been prompted and the turn has answered. */
async function userTurnIn(world: SkillsWorld, line: JsonRecord): Promise<void> {
  const promptsBefore = promptCallsOf(world.agy).length;
  const resultsBefore = resultCountOf(world);
  world.stdin.push(line);
  await waitUntil(
    () => promptCallsOf(world.agy).length > promptsBefore && resultCountOf(world) > resultsBefore,
  );
}

async function finishSkills(world: SkillsWorld): Promise<void> {
  world.stdin.end();
  await world.running;
}

export type { SkillsWorld };
export {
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
};
