import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import { commandNotice, notice, type RunningCommand, runCommand, THREAD_ID } from "./_codex-restart-fake.ts";
import { beginTurn, endTurn, lastCodex, lastStarted, type RestartWorld } from "./_codex-restart-world.ts";

/*
 * What a Codex leaves running after a turn, a change to its connectors, and the question the person is asked when the
 * change would end what runs.
 */

const DESK = { type: "sdk", name: "desk" };
const TWO = { type: "http", url: "http://127.0.0.1:9/mcp" };
const AGENT_ID = "thread-agent";
const AGENT_TURN = "agent-turn";
const SERVER: RunningCommand = {
  id: "cmd-1",
  command: "npm run dev",
  processId: "4242",
  threadId: THREAD_ID,
  turnId: "codex-1-turn-1",
};
const BUILD: RunningCommand = {
  id: "cmd-2",
  command: "make release",
  processId: "4343",
  threadId: THREAD_ID,
  turnId: "codex-1-turn-1",
};

function setServers(servers: JsonRecord): JsonRecord {
  return { subtype: "mcp_set_servers", servers };
}

function startedWith(world: RestartWorld): readonly (readonly string[])[] {
  return world.started.map(({ servers }) => [...servers].sort());
}

function questionsOf(world: RestartWorld): readonly JsonRecord[] {
  return world.emitted.filter(
    (line) => stringField(recordField(line, "request"), "tool_name") === "AskUserQuestion",
  );
}

/** The question the person is asked after `last`, or the first one. */
async function questionAfter(world: RestartWorld, last?: JsonRecord): Promise<JsonRecord> {
  const next = (): JsonRecord | undefined => {
    const questions = questionsOf(world);
    return questions[questions.findIndex(({ request_id: id }) => id === last?.request_id) + 1];
  };
  await waitUntil(() => next() !== undefined, "the person asked");
  return next() ?? {};
}

function terminalsEnded(world: RestartWorld): readonly unknown[] {
  return world.started.flatMap(({ codex }) =>
    codex.calls.filter((call) => call.method.includes("terminate")).map((call) => call.params.processId),
  );
}

/** Answers the question with the choice `label`, or with a choice and a note the person wrote beside it. */
function answer(
  world: RestartWorld,
  question: JsonRecord,
  given: string | { readonly label: string; readonly notes: string },
): void {
  const input = recordField(recordField(question, "request"), "input");
  const [first] = arrayField(input, "questions").filter(isJsonRecord);
  const asked = stringField(first, "question") ?? "";
  let updatedInput: JsonRecord = { ...input, answers: { [asked]: given } };
  if (typeof given !== "string") {
    const { label, notes } = given;
    updatedInput = { ...input, answers: { [asked]: label }, annotations: { [asked]: { notes } } };
  }
  world.stdin.push({
    type: "control_response",
    response: {
      subtype: "success",
      ...wireObject([["request_id", question.request_id]]),
      response: { behavior: "allow", updatedInput },
    },
  });
}

function wasWithdrawn(world: RestartWorld, question: JsonRecord): boolean {
  return world.emitted.some(
    (line) => line.type === "control_cancel_request" && line.request_id === question.request_id,
  );
}

/** The turns Codex was asked to stop. */
function stoppedTurns(world: RestartWorld): readonly unknown[] {
  return world.started.flatMap(({ codex }) =>
    codex.calls.filter(({ method }) => method === "turn/interrupt").map(({ params }) => params.turnId),
  );
}

function startCommand(world: RestartWorld, command: RunningCommand): void {
  runCommand(lastStarted(world), command);
}

/** A turn that leaves `command`, or `npm run dev`, running. */
async function leaveCommandRunning(world: RestartWorld, command: RunningCommand = SERVER): Promise<void> {
  await beginTurn(world, `Start ${command.command}`);
  startCommand(world, command);
  await endTurn(world);
}

function endCommand(world: RestartWorld, command: RunningCommand = SERVER): void {
  const { codex, commands } = lastStarted(world);
  commands.delete(command.processId);
  codex.emit(commandNotice("item/completed", command, { status: "completed", aggregatedOutput: "bye" }));
}

/** Codex tells the subagent's turns as it does the session's, by the subagent's thread. */
function endAgent(world: RestartWorld, id = AGENT_TURN): void {
  const turn = { id, status: "completed" };
  lastCodex(world).emit(notice("turn/completed", { threadId: AGENT_ID, turn }));
}

/** Codex says the subagent `agent` started its turn `id`. */
function startAgentTurn(world: RestartWorld, agent = AGENT_ID, id = AGENT_TURN): void {
  lastCodex(world).emit(notice("turn/started", { threadId: agent, turn: { id } }));
}

/** Codex says it spawned the subagent `agent` for `prompt`, which can come before its turn starts and after. */
function spawnAgent(world: RestartWorld, prompt: string, agent = AGENT_ID): void {
  const spawned = {
    id: `give-${agent}-${prompt}`,
    type: "collabAgentToolCall",
    tool: "spawnAgent",
    status: "completed",
    prompt,
    receiverThreadIds: [agent],
  };
  lastCodex(world).emit(notice("item/completed", { threadId: THREAD_ID, item: spawned }));
}

/** Codex says a step about the subagent `AGENT_ID` is over, one of its own tools or what it tells of a subagent. */
function agentStep(world: RestartWorld, step: JsonRecord): void {
  const finished = { id: `step-${JSON.stringify(step)}`, ...step };
  lastCodex(world).emit(notice("item/completed", { threadId: THREAD_ID, item: finished }));
}

/** The session's turn gives the subagent `prompt` to do, in the subagent's turn `id`. */
function giveAgent(world: RestartWorld, prompt: string, id = AGENT_TURN): void {
  startAgentTurn(world, AGENT_ID, id);
  spawnAgent(world, prompt);
}

/** A turn that leaves a subagent working on `prompt`. */
async function leaveAgentWorking(world: RestartWorld, prompt: string): Promise<void> {
  await beginTurn(world, "Delegate");
  giveAgent(world, prompt);
  await endTurn(world);
}

export {
  AGENT_ID,
  AGENT_TURN,
  agentStep,
  answer,
  BUILD,
  DESK,
  endAgent,
  endCommand,
  giveAgent,
  leaveAgentWorking,
  leaveCommandRunning,
  questionAfter,
  questionsOf,
  setServers,
  spawnAgent,
  startAgentTurn,
  startCommand,
  startedWith,
  stoppedTurns,
  TWO,
  terminalsEnded,
  wasWithdrawn,
};
