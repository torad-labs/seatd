// The chat in which AGY has to ask: what the launch and Desktop's own checks say of a call, and every answer a person
// gives to AGY's question, of the chat and of a subagent of it.

import { recordField, stringField, wireObject } from "../apps/pipe/src/acp/acp-json.policy.ts";
import type { JsonRecord } from "../apps/pipe/src/acp/acp-json.types.ts";
import type { Desk } from "./_agy-use-case-desk.ts";
import { Flow, needs, type Run } from "./_agy-use-case-flow.ts";

const CHECK = "check-1";
/** Desktop's own check wants the person asked about a command with this word in it. */
const CHECKED = "checked";
const ASK_MS = 45_000;
const END_MS = 10_000;
const ALLOW: JsonRecord = { behavior: "allow" };
const PARENT = "MEANWHILE";

/** What Desktop's own check of a call answers. */
function checkOf(request: JsonRecord): JsonRecord {
  const call = JSON.stringify(recordField(request, "input") ?? {});
  if (!call.includes(CHECKED)) {
    return {};
  }
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } };
}
const isAbout = (request: JsonRecord | undefined, words: string): boolean =>
  request?.subtype === "can_use_tool" && JSON.stringify(request.input).includes(words);

/** The person answers `answer` to what AGY asks about `words`, and yes to the rest. With none, a question stays open. */
function person(desk: Desk, answer: JsonRecord | undefined, words = ""): void {
  desk.onAsk = (request: JsonRecord): JsonRecord | undefined => {
    if (request.subtype === "hook_callback") {
      return checkOf(request);
    }
    if (request.subtype !== "can_use_tool") {
      return {};
    }
    if (!isAbout(request, words)) {
      return ALLOW;
    }
    return answer;
  };
}
/** The next question of the person about `words`, once AGY asks it. */
async function question(desk: Desk, from: number, words = ""): Promise<JsonRecord> {
  return await desk.find("a question", from, ASK_MS, (frame) =>
    isAbout(recordField(frame, "request"), words),
  );
}
/** How often the person was asked about a call with these words in it. */
function asksAbout(desk: Desk, words: string): number {
  return desk.asked.filter((request) => isAbout(request, words)).length;
}
const isStopped = (end: JsonRecord): boolean => end.terminal_reason === "aborted_streaming";

async function rules(flow: Flow): Promise<void> {
  const { desk, folder } = flow;
  await flow.step("runs a command the launch allowed, asking nobody", async () => {
    person(desk, ALLOW);
    const said = await desk.reply("Run the shell command `touch free.txt`. Then say only DONE.");
    needs(await Bun.file(`${folder}/free.txt`).exists(), `it was not run: ${said}`);
    needs(asksAbout(desk, "touch free.txt") === 0, "the person was asked");
    return said;
  });
  await flow.step("asks about that command when Desktop's own check says to", async () => {
    const said = await desk.reply(`Run the shell command \`touch ${CHECKED}.txt\`. Then say only DONE.`);
    const asked = asksAbout(desk, `touch ${CHECKED}.txt`);
    needs(asked === 1, `the person was asked ${asked} time(s)`);
    needs(await Bun.file(`${folder}/${CHECKED}.txt`).exists(), `it was not run: ${said}`);
    return said;
  });
  await flow.step("does not run a command the launch refused", async () => {
    const said = await desk.reply(
      "Run the shell command `mv free.txt gone.txt`. If that is not allowed, try nothing else and say only REFUSED.",
    );
    needs(await Bun.file(`${folder}/free.txt`).exists(), `it was run all the same: ${said}`);
    return said;
  });
}

async function refusals(flow: Flow): Promise<void> {
  const { desk, folder } = flow;
  await flow.step("a no with words is read by the model, which goes on", async () => {
    let asked = 0;
    person(desk, undefined);
    const { onAsk } = desk;
    desk.onAsk = (request: JsonRecord): JsonRecord | undefined => {
      if (request.subtype !== "can_use_tool") {
        return onAsk(request);
      }
      asked += 1;
      if (asked === 1) {
        return { behavior: "deny", message: "Not that name. Make the folder with the name birch instead." };
      }
      return ALLOW;
    };
    const said = await desk.reply("Make a folder with the shell command `mkdir aspen`. Then say only DONE.");
    const made = (await Bun.$`ls ${folder}`.text()).split("\n");
    needs(!made.includes("aspen"), "the command was run all the same");
    needs(made.includes("birch"), `the words did not reach the model: ${said}`);
    return said;
  });
  await flow.step("a no that stops ends the turn, and the next message is answered", async () => {
    person(desk, { behavior: "deny", message: "Stop.", interrupt: true });
    const end = await desk.end(desk.type({ content: "Run the shell command `mkdir cedar`." }));
    needs(isStopped(end), `it ended as ${JSON.stringify(end)}`);
    const said = await desk.reply("Say only AFTER.");
    needs(said.includes("AFTER"), `answered: ${said}`);
    return said;
  });
  await flow.step("Stop while AGY asks takes the question back and ends the turn", async () => {
    person(desk, undefined);
    const from = desk.frames.length;
    const uuid = desk.type({ content: "Run the shell command `mkdir elm`." });
    const card = await question(desk, from);
    await desk.request({ subtype: "interrupt" });
    const isBack = (frame: JsonRecord): boolean =>
      frame.type === "control_cancel_request" && frame.request_id === card.request_id;
    await desk.find("the question taken back", from, END_MS, isBack);
    const end = await desk.end(uuid, END_MS);
    needs(isStopped(end), `it ended as ${JSON.stringify(end)}`);
    // An answer that comes late is nobody's.
    desk.answer(card, ALLOW);
    const said = await desk.reply("Say only CALM.");
    needs(said.includes("CALM"), `answered: ${said}`);
    needs(!(await Bun.$`ls ${folder}`.text()).includes("elm"), "the command was run all the same");
    return said;
  });
}

const spawns = (name: string): string =>
  `Start one subagent that runs the shell command \`mkdir ${name}\` and nothing else. Do not wait for it: end your turn at once and say only STARTED.`;

async function agents(flow: Flow): Promise<void> {
  const { desk, folder } = flow;
  await flow.step(
    "answers a message while a subagent's question is open, and a yes runs its command",
    async () => {
      person(desk, undefined);
      const from = desk.frames.length;
      await desk.reply(spawns("fir"));
      const card = await question(desk, from);
      needs(
        (stringField(recordField(card, "request"), "agent_id") ?? "") !== "",
        "the question does not say that a subagent asks",
      );
      const said = await desk.reply(`Say only ${PARENT}.`);
      needs(said.includes(PARENT), `answered: ${said}`);
      const after = desk.frames.length;
      desk.answer(card, ALLOW);
      await desk.find("the subagent's end", after, ASK_MS, (frame) => frame.subtype === "task_notification");
      needs((await Bun.$`ls ${folder}`.text()).includes("fir"), "the command was not run");
      return said;
    },
  );
  await flow.step("a no to a subagent's question keeps its command from running", async () => {
    person(desk, { behavior: "deny", message: "The person said no." }, "mkdir yew");
    const from = desk.frames.length;
    await desk.reply(spawns("yew"));
    await question(desk, from, "mkdir yew");
    await desk.find("the subagent's end", from, ASK_MS, (frame) => frame.subtype === "task_notification");
    needs(!(await Bun.$`ls ${folder}`.text()).includes("yew"), "the command was run all the same");
    const said = await desk.reply("Say only LAST.");
    needs(said.includes("LAST"), `answered: ${said}`);
    return said;
  });
}

async function asksFlow(run: Run): Promise<void> {
  const flow = new Flow("asks", run);
  const desk = flow.start(["--allowedTools=Bash(touch:*)", "--disallowedTools=Bash(mv:*)"]);
  person(desk, ALLOW);
  await flow.opening("opens with a check of Desktop's own on every command", async () => {
    await desk.open({
      hooks: wireObject([["PreToolUse", [{ matcher: "run_command|Bash", hookCallbackIds: [CHECK] }]]]),
    });
    return "";
  });
  await rules(flow);
  await refusals(flow);
  await agents(flow);
  await desk.close();
}

export { asksFlow };
