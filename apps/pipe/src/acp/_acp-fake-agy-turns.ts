import { askHooks } from "./_acp-fake-agy-hooks.ts";
import { asObject, type JsonObject, listOf, objectOf, snakeCased, textOf } from "./_acp-fake-agy-json.ts";
import { connectMcpServers } from "./_acp-fake-agy-mcp.ts";
import {
  appendLine,
  complain,
  giveUp,
  note,
  print,
  shell,
  type World,
} from "./_acp-fake-agy-wire.adapter.ts";
import { hasWords, leaveWord, takeWords, type Word } from "./_acp-fake-agy-words.ts";

/*
 * The turns of the stand-in `agy` (`_acp-fake-agy.adapter.ts`), in the shapes `agy` 1.6.2 was recorded writing: the
 * steps of a conversation in its transcript, and on the pipe, where a step is held back while an earlier one runs. The
 * model is the test: a turn stays open after each model call until the test says what the model did.
 */

const NOTED = "Noted.";
const SYSTEM_MESSAGE =
  "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.";

/** The files `agy` keeps a conversation's steps in: the shortened one, and the one that shortens nothing. */
function transcriptsOf(world: World, conversation: string): readonly string[] {
  const logs = `${world.brain}/${conversation}/.system_generated/logs`;
  return [`${logs}/transcript.jsonl`, `${logs}/transcript_full.jsonl`];
}

/** Begins the transcript of a conversation, or leaves the one there is. */
function openTranscript(world: World, conversation: string): void {
  const paths = transcriptsOf(world, conversation);
  shell('for path; do mkdir -p "$(dirname "$path")" && : >> "$path" || exit 1; done', paths);
}

function takeStep(world: World, conversation: string, given?: number): number {
  const free = world.steps.get(conversation) ?? 0;
  const step = given ?? free;
  world.steps.set(conversation, Math.max(free, step + 1));
  return step;
}

function flushFull(world: World, fullPath = transcriptsOf(world, world.conversation)[1] ?? ""): void {
  for (const held of world.heldFull.splice(0)) {
    appendLine(held, [fullPath]);
  }
}

/** Writes a step of a conversation, its own unless said, in the conversation's transcript. */
function record(world: World, step: number, fields: JsonObject, conversation = world.conversation): void {
  const [shortPath = "", fullPath = ""] = transcriptsOf(world, conversation);
  flushFull(world, fullPath);
  appendLine(
    snakeCased({ stepIndex: step, status: "DONE", createdAt: new Date().toISOString(), ...fields }),
    [shortPath, fullPath],
  );
}

function recordShortOnly(world: World, step: number, fields: JsonObject): void {
  const [shortPath = ""] = transcriptsOf(world, world.conversation);
  const line = snakeCased({
    stepIndex: step,
    status: "DONE",
    createdAt: new Date().toISOString(),
    ...fields,
  });
  appendLine(line, [shortPath]);
  world.heldFull.push(line);
}

function recordNext(world: World, fields: JsonObject, conversation = world.conversation): number {
  const step = takeStep(world, conversation);
  record(world, step, fields, conversation);
  return step;
}

function recordSystem(world: World, source: string, text: string, conversation?: string): number {
  const content = `${SYSTEM_MESSAGE}\n\n<SYSTEM_MESSAGE>\n${text}\n</SYSTEM_MESSAGE>`;
  return recordNext(world, { source, type: "SYSTEM_MESSAGE", content }, conversation);
}

/** Says something of a step on the pipe, once every step before it is over. */
function tell(world: World, step: number, update: JsonObject): void {
  const line = { event: "step_update", stepUpdate: { stepIndex: step, ...update } };
  const waiting = [...world.untold, { step, line }].toSorted((one, other) => one.step - other.step);
  const firstRunning = Math.min(...world.running);
  world.untold = waiting.filter((kept) => kept.step > firstRunning);
  for (const { line: said } of waiting.filter((told) => told.step <= firstRunning)) {
    print(said);
  }
}

function begin(world: World, step: number, name: string): void {
  world.running.add(step);
  world.awaited.add(step);
  tell(world, step, { state: "ACTIVE", stepType: "tool", toolName: name });
}

function end(world: World, step: number, state = "DONE"): void {
  world.running.delete(step);
  tell(world, step, { state, stepType: "tool" });
}

/** The model writes a piece of its reply. The transcript has nothing of a reply before it is whole (agy 1.6.4). */
function write(world: World, text: string): void {
  const { step, text: before } = world.reply ?? { step: takeStep(world, world.conversation), text: "" };
  world.reply = { step, text: before + text };
  tell(world, step, { state: "ACTIVE", stepType: "agent_response", textDelta: text });
}

/** The model ends its reply with `text`: it is whole then, and in the transcript. */
function say(world: World, text: string, options: { readonly shouldHoldFull?: boolean } = {}): void {
  write(world, text);
  const { step, text: whole } = world.reply ?? { step: 0, text };
  world.reply = undefined;
  const entry = { source: "MODEL", type: "PLANNER_RESPONSE", content: whole };
  if (options.shouldHoldFull === true) {
    recordShortOnly(world, step, entry);
  } else {
    record(world, step, entry);
  }
  tell(world, step, { state: "DONE", stepType: "agent_response", textDelta: "\n" });
}

/** The person's message is in the conversation; the turn is open on it. */
function hear(world: World, source: string, text: string): void {
  const step = recordNext(world, {
    source,
    type: "USER_INPUT",
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  });
  tell(world, step, { state: "DONE", stepType: "user_input" });
}

/** The words of tasks and subagents that no `agy` of the conversation has read. */
async function readInbox(world: World): Promise<void> {
  for (const { sender, text } of await takeWords(world)) {
    const at = new Date().toISOString();
    const step = recordSystem(
      world,
      "SYSTEM",
      `[Message] timestamp=${at} sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${text}`,
    );
    tell(world, step, { state: "DONE", stepType: "system_message" });
  }
}

/** What the `PreInvocation` hook puts in the conversation before the model is called. */
function inject(world: World, reply: JsonObject): { readonly messages: string[]; readonly told: string[] } {
  const messages: string[] = [];
  const told: string[] = [];
  for (const step of listOf(reply, "injectSteps").map(asObject)) {
    const message = textOf(step, "userMessage");
    const system = textOf(objectOf(step, "systemMessage"), "systemMessage");
    if (message !== undefined) {
      hear(world, "SYSTEM_SDK", message);
      messages.push(message);
    } else if (system !== undefined) {
      recordSystem(
        world,
        "SYSTEM_SDK",
        `The following system message was injected by a PreInvocation hook:\n${system}`,
      );
      told.push(system);
    }
  }
  return { messages, told };
}

/** The model is called: with what came since, with what the hook adds, and with `message` when a turn begins on one. */
async function callModel(world: World, message?: string): Promise<void> {
  world.isWorking = true;
  world.isAsleep = false;
  await readInbox(world);
  const reply = await askHooks(world, "PreInvocation", { conversationId: world.conversation });
  const given = inject(world, reply);
  if (message !== undefined) {
    given.messages.unshift(message);
  }
  for (const text of given.messages) {
    world.messages.push({ text, told: given.told, isOpen: true });
    note(world, { event: "message", conversation: world.conversation, text, told: given.told });
  }
  if (reply.terminationBehavior === "terminate") {
    await endTurn(world);
  } else if (world.plan.reply !== undefined && given.messages.length > 0) {
    say(world, world.plan.reply);
    await endTurn(world);
  } else if (!world.messages.some((heard) => heard.isOpen)) {
    // Woken by a word alone: nobody waits for what the model says of it.
    say(world, NOTED);
    await endTurn(world);
  }
}

/** Goes on with the turn once what it does now is over. */
function next(world: World, work: () => Promise<void>): void {
  world.turn = world.turn.then(work).catch((error: unknown) => complain(String(error)));
}

/** The model has an answer to a call it made, and is called again once it has one to each. */
function answered(world: World, step: number): void {
  if (world.awaited.delete(step) && world.awaited.size === 0 && world.isWorking) {
    next(world, () => callModel(world));
  }
}

/** A message on the pipe begins a turn, with the MCP servers of the folders connected as they are now. */
async function takeMessage(world: World, text: string): Promise<void> {
  const { failure, isStuck } = world.plan;
  if (failure !== undefined || isStuck === true) {
    note(world, { event: "left unread", text });
    if (failure !== undefined) {
      giveUp(failure, { canRetry: false });
    }
    return;
  }
  hear(world, "USER_EXPLICIT", text);
  await connectMcpServers(world);
  await callModel(world, text);
}

/** The model made no call. `agy` ends the turn, goes on, or waits for what still runs, as its `Stop` hook says. */
async function endTurn(world: World): Promise<void> {
  for (const message of world.messages) {
    message.isOpen = false;
  }
  world.isWorking = false;
  const fullyIdle =
    world.running.size === 0 && [...world.subagents.values()].every((subagent) => subagent.timesEnded > 0);
  const reply = await askHooks(world, "Stop", { conversationId: world.conversation, fullyIdle });
  if (reply.decision === "continue") {
    recordSystem(world, "SYSTEM", `Stop hook blocked termination: ${textOf(reply, "reason") ?? ""}`);
    await callModel(world);
  } else if (fullyIdle) {
    print({ event: "result", result: { conversationId: world.conversation, status: "SUCCESS" } });
  } else if (await hasWords(world)) {
    await callModel(world);
  } else {
    world.isAsleep = true;
  }
}

/** A task or a subagent has word for the conversation: read before the next model call, which it may bring about. */
async function takeWord(world: World, word: Word): Promise<void> {
  leaveWord(world, word);
  if (world.isWorking) {
    await readInbox(world);
  } else if (world.isAsleep) {
    next(world, () => callModel(world));
  }
}

export {
  answered,
  begin,
  end,
  endTurn,
  flushFull,
  next,
  openTranscript,
  record,
  recordNext,
  recordSystem,
  say,
  takeMessage,
  takeStep,
  takeWord,
  transcriptsOf,
  write,
};
