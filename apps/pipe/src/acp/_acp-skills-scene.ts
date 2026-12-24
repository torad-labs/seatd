import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionMapping, AgentAnswer, DiscoveredSkills, JsonRecord, JsonValue } from "./acp.types.ts";
import type { MemoryFileText } from "./acp-context.types.ts";
import { arrayField, recordField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * The scene the session skills tests share: an `agy` that knows a resumed conversation or not, a Desktop session over
 * it with scripted skill discoveries, the discoveries and lines the tests act on, and the readers they use (the brief
 * and the prompts `agy` got, control replies).
 */

const MODEL_ARGV = ["--model=claude-antigravity--gem-4-neon"];
const EMPTY_DISCOVERY: DiscoveredSkills = { commands: [], skillNames: [] };

const INDEX_HEADER =
  "Local skills available (read the SKILL.md at the path when a task matches; do not load them otherwise):";
const INDEX_TEXT = `${INDEX_HEADER}\n- audit: Run an audit in depth (/home/user/.claude/skills/audit/SKILL.md)`;
const MEMORY: readonly MemoryFileText[] = [
  { path: "/home/user/.claude/CLAUDE.md", type: "User", text: "Remember this." },
];
const RESUME_ARGV = ["--resume=agy-sess-1", "--model=claude-antigravity--gem-4-neon"];
/** What the session map says of the conversation `RESUME_ARGV` names: `agy`'s own, holding no servers. */
const RESUMED: ReadonlyMap<string, AcpSessionMapping> = new Map([
  ["agy-sess-1", { agySessionId: "agy-sess-1", lastSyncedUuid: null, hasPinnedServers: false }],
]);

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
      description: "Set a goal",
      hint: "",
      body: "Goal: $ARGUMENTS.",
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

interface SkillsAgyOptions {
  /** False for an `agy` that does not know the conversation it is asked to take up again. */
  readonly isResumeAccepted?: boolean;
  /** When given, the first prompt stays open until this is resolved, so a test can act mid-turn. */
  readonly firstPrompt?: PromiseWithResolvers<AgentAnswer>;
}

function createSkillsAgy(options: SkillsAgyOptions = {}): FakeAgy {
  return createFakeAgy((method, _params, self): AgentAnswer | Promise<AgentAnswer> => {
    if (method === "reopen" && options.isResumeAccepted === false) {
      return { kind: "refused", message: "conversation not found" };
    }
    if (method === "prompt") {
      if (options.firstPrompt !== undefined && promptCallsOf(self).length === 1) {
        return options.firstPrompt.promise;
      }
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: ROSTER_RESULT };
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
    initialMappings: RESUMED,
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
  return callsOf(agy, "prompt");
}

/** The brief `agy` was last given. */
function briefGivenTo(agy: FakeAgy): string | undefined {
  return agy.briefs.at(-1);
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
};
