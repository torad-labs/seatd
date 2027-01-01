// The chat in which AGY works: files, commands, Desktop's own tools, questions, background work and subagents.

import {
  arrayField,
  isJsonRecord,
  recordField,
  stringField,
  wireObject,
} from "../apps/pipe/src/acp/acp-json.policy.ts";
import type { JsonRecord } from "../apps/pipe/src/acp/acp-json.types.ts";
import type { Desk } from "./_agy-use-case-desk.ts";
import { Flow, needs, type Run } from "./_agy-use-case-flow.ts";

const SERVER = "parcels";
const PARCEL_TOOL: JsonRecord = {
  name: "parcel_lookup",
  description: "Looks up which city a parcel is in.",
  inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
};
/** One the launch says nobody has to be asked about. */
const FREE_TOOL = "parcel_weight";
const WEIGHT_TOOL: JsonRecord = {
  ...PARCEL_TOOL,
  name: FREE_TOOL,
  description: "Says how much a parcel weighs.",
};
const TASK_MS = 10_000;

/** Desktop's own tool server, which AGY reaches through the pipe. */
function parcels(message: JsonRecord | undefined): JsonRecord {
  const answer = (result: JsonRecord): JsonRecord =>
    wireObject([["mcp_response", { jsonrpc: "2.0", id: message?.id ?? 0, result }]]);
  const method = stringField(message, "method");
  if (method === "initialize") {
    const protocolVersion = stringField(recordField(message, "params"), "protocolVersion") ?? "2025-06-18";
    return answer({
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: SERVER, version: "1" },
    });
  }
  if (method === "tools/list") {
    return answer({ tools: [PARCEL_TOOL, WEIGHT_TOOL] });
  }
  if (method === "tools/call") {
    let text = "The parcel is in LISBON.";
    if (recordField(message, "params")?.name === FREE_TOOL) {
      text = "The parcel weighs 42 kilos.";
    }
    return answer({ content: [{ type: "text", text }] });
  }
  return answer({});
}

/** The person picks the second answer of the first question. */
function picked(input: JsonRecord): JsonRecord {
  const { questions } = input;
  if (!Array.isArray(questions)) {
    return { behavior: "deny", message: "no question" };
  }
  const first = questions.find(isJsonRecord);
  const options = arrayField(first, "options");
  if (options.length === 0) {
    return { behavior: "deny", message: "no options" };
  }
  const label = stringField(options.filter(isJsonRecord)[1], "label") ?? "";
  const answers = { [stringField(first, "question") ?? ""]: label };
  return { behavior: "allow", updatedInput: { ...input, answers } };
}

function person(desk: Desk, isWilling: () => boolean): void {
  desk.onAsk = (request: JsonRecord): JsonRecord => {
    if (request.subtype === "mcp_message") {
      return parcels(recordField(request, "message"));
    }
    const input = recordField(request, "input") ?? {};
    if (request.subtype !== "can_use_tool") {
      return {};
    }
    if (request.tool_name === "AskUserQuestion") {
      return picked(input);
    }
    if (isWilling()) {
      return { behavior: "allow", updatedInput: input };
    }
    return { behavior: "deny", message: "The person said no." };
  };
}

async function files(flow: Flow, will: { isWilling: boolean }): Promise<void> {
  const { desk, folder } = flow;
  await Bun.write(`${folder}/note.txt`, "the colour is TEAL\n");
  await flow.step("reads a file and shows the tool card", async () => {
    const from = desk.frames.length;
    const said = await desk.reply("Read note.txt in this folder and say only the colour.");
    needs(said.toUpperCase().includes("TEAL"), `answered: ${said}`);
    const cards = desk.blocks(from, "tool_use");
    const results = desk.blocks(from, "tool_result");
    needs(cards.length > 0, "the answer came, but no tool card was shown");
    needs(results.length >= cards.length, `${cards.length} tool card(s) but ${results.length} result(s)`);
    return cards.map((card) => stringField(card, "name")).join(", ");
  });
  await flow.step("writes a file once the person allows it", async () => {
    const asked = desk.leaves;
    const said = await desk.reply("Create a file named made.txt with the text HELLO. Then say DONE.");
    needs(await Bun.file(`${folder}/made.txt`).exists(), `no file was made: ${said}`);
    needs(desk.leaves > asked, "nobody was asked");
    return said;
  });
  await flow.step("does not write when the person refuses", async () => {
    will.isWilling = false;
    const asked = desk.leaves;
    const said = await desk.reply(
      "Create a file named refused.txt with the text NO. If you are not allowed, try nothing else and say only REFUSED.",
    );
    will.isWilling = true;
    needs(!(await Bun.file(`${folder}/refused.txt`).exists()), "the file was made all the same");
    needs(desk.leaves > asked, "nobody was asked");
    return said;
  });
}

/** The tools the person was asked about, by the name each was given. */
function askedFrom(desk: Desk, from: number): string[] {
  return desk.asked
    .slice(from)
    .filter((request) => request.subtype === "can_use_tool")
    .map((request) => stringField(request, "tool_name") ?? "");
}

async function work(flow: Flow): Promise<void> {
  const { desk } = flow;
  await flow.step("runs a shell command", async () => {
    const said = await desk.reply(
      "Run the shell command `echo shell-$((40+2))` and say only what it printed.",
    );
    needs(said.includes("shell-42"), `answered: ${said}`);
    return said;
  });
  await flow.step("uses a tool Desktop serves, asking once and by Desktop's name for it", async () => {
    const from = desk.asked.length;
    const said = await desk.reply("Use the parcel_lookup tool for parcel A1 and say only the city.");
    needs(said.toLowerCase().includes("lisbon"), `answered: ${said}`);
    const names = askedFrom(desk, from);
    needs(names.join() === `mcp__${SERVER}__parcel_lookup`, `asked about: ${names.join() || "nothing"}`);
    return said;
  });
  await flow.step("uses a tool Desktop allowed at the start, asking nobody", async () => {
    const from = desk.asked.length;
    const said = await desk.reply("Use the parcel_weight tool for parcel A1 and say only the number.");
    needs(said.includes("42"), `answered: ${said}`);
    const names = askedFrom(desk, from);
    needs(names.length === 0, `asked about: ${names.join()}`);
    return said;
  });
  await flow.step("asks a question with choices", async () => {
    const said = await desk.reply(
      "Ask me one multiple choice question with your question tool: tea or coffee? Then say only my choice.",
    );
    const isAsked = desk.asked.some((request) => request.tool_name === "AskUserQuestion");
    needs(isAsked, `no question card was shown: ${said}`);
    needs(said.toLowerCase().includes("coffee"), `the second choice was picked, and it answered: ${said}`);
    return said;
  });
}

/** A command AGY leaves running: the turn ends, and the command is Desktop's to see, read and stop. */
async function beside(flow: Flow): Promise<void> {
  const { desk } = flow;
  let task = "";
  const about = async (subtype: string): Promise<string> =>
    JSON.stringify(
      await desk.request(
        wireObject([
          ["subtype", subtype],
          ["task_id", task],
        ]),
      ),
    );
  await flow.step("leaves a command running and ends its turn", async () => {
    const from = desk.frames.length;
    const said = await desk.reply(
      "Start the shell command `echo early; sleep 60; echo late` in the background, do not wait for it, and say STARTED.",
    );
    needs(said.includes("STARTED"), `answered: ${said}`);
    const shown = await desk.find("the task", from, TASK_MS, isTask);
    task = stringField(shown, "task_id") ?? "";
    return task;
  });
  await flow.step("reads a background command's output", async () => {
    const output = await about("get_task_output");
    needs(output.includes("early"), output);
    return output;
  });
  await flow.step("stops a background command", async () => await about("stop_task"));
}

function isTask(frame: JsonRecord): boolean {
  return frame.type === "system" && (stringField(frame, "task_id") ?? "") !== "";
}
/** A turn that answers no message of the person's. */
function isUnasked(frame: JsonRecord): boolean {
  return frame.type === "result" && frame.user_message_uuid === undefined;
}

async function byItself(flow: Flow): Promise<void> {
  const { desk } = flow;
  await flow.step("says by itself that a background command has ended", async () => {
    const from = desk.frames.length;
    await desk.reply(
      "Start the shell command `sleep 5; echo BELL` in the background, do not wait for it, and say STARTED. When it has ended, say what it printed.",
    );
    const own = await desk.find("a turn of AGY's own", from, TASK_MS, isUnasked);
    const said = stringField(own, "result") ?? "";
    needs(said.includes("BELL"), `said: ${said}`);
    return said;
  });
  await flow.step("uses a subagent and shows it", async () => {
    const from = desk.frames.length;
    const isAnswer = (frame: JsonRecord): boolean =>
      frame.type === "result" && (stringField(frame, "result") ?? "").toUpperCase().includes("TEAL");
    await desk.reply(
      "Use a subagent to read note.txt and tell you the colour. Wait for it, then say only the colour.",
    );
    // AGY may end its turn while the subagent works, and answer by itself once it has.
    const answer = await desk.find("the colour", from, TASK_MS, isAnswer);
    const isShown = desk.frames.slice(from).some(({ frame }) => typeof frame.parent_tool_use_id === "string");
    needs(isShown, "the answer came, but nothing of the subagent was shown");
    return stringField(answer, "result") ?? "";
  });
}

/** What AGY would ask about on its own screen in its automatic mode is asked of the person too. */
async function automatic(flow: Flow): Promise<void> {
  const { desk } = flow;
  await flow.step("uses a tool Desktop serves in AGY's automatic mode", async () => {
    await desk.request({ subtype: "set_permission_mode", mode: "auto" });
    const said = await desk.reply("Use the parcel_lookup tool for parcel B2 and say only the city.");
    needs(said.toLowerCase().includes("lisbon"), `answered: ${said}`);
    return said;
  });
}

async function toolsFlow(run: Run): Promise<void> {
  const flow = new Flow("tools", run);
  const desk = flow.start([`--allowedTools=mcp__${SERVER}__${FREE_TOOL}`]);
  const will = { isWilling: true };
  person(desk, () => will.isWilling);
  await flow.opening("opens with a tool server of Desktop's", async () => {
    await desk.open({ sdkMcpServers: [SERVER] });
    return "";
  });
  await files(flow, will);
  await work(flow);
  await beside(flow);
  await byItself(flow);
  await automatic(flow);
  await desk.close();
}

export { toolsFlow };
