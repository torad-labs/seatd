// A stand-in for a program that speaks Claude Code's stream and begins turns itself, as Claude Code does when a
// plugin submits a prompt: it answers `initialize` with its yes and then says two turns nobody's input opened. Each is
// the line that names its message as the turn begins, that message, the line that answers it, and the result. Between
// the second turn's answer and its result it says the first turn's result again, as history coming by a second time.
// A person's message it answers only after one more turn of its own, as a plugin's prompt that came first would have
// it. The message HOLD it takes up and says nothing more to, as a model that has not answered yet, until it is told to
// stop.
const OWN_TURNS: string = import.meta.path;
const REPLIES: readonly string[] = ["the first reply", "the second reply"];
const BETWEEN = "a reply of its own first";
const ANSWER = "the answer to the person";
const HOLD = "say nothing until stopped";

type Named = readonly (readonly [string, unknown])[];

function lineOf(fields: Named): string {
  return `${JSON.stringify(Object.fromEntries(fields))}\n`;
}

/** How a line names the message it belongs to. */
function naming(message: string): Named {
  return [
    ["parent_tool_use_id", null],
    ["user_message_uuid", message],
    ["user_message_uuids", [message]],
  ];
}

/** The line that says a turn begins, with the message it takes up. */
function begun(message: string): string {
  return lineOf([
    ["type", "system"],
    ["subtype", "init"],
    ["uuid", crypto.randomUUID()],
    ["user_message_uuids", [message]],
  ]);
}

function resultOf(message: string, fields: Named): string {
  return lineOf([["type", "result"], ["uuid", crypto.randomUUID()], ...fields, ...naming(message)]);
}

/** The lines of one turn the program began: its own message, the answer, and the result that ends it. */
function turnOf(reply: string): { readonly said: string; readonly result: string } {
  const message = crypto.randomUUID();
  const origin = { kind: "plugin", name: "stand-in" };
  const asked = lineOf([
    ["type", "user"],
    ["uuid", message],
    ["parent_tool_use_id", null],
    ["isReplay", true],
    ["origin", origin],
    ["message", { role: "user", content: "a plugin sent a message" }],
  ]);
  const answered = lineOf([
    ["type", "assistant"],
    ["uuid", crypto.randomUUID()],
    ...naming(message),
    ["message", { role: "assistant", content: [{ type: "text", text: reply }] }],
  ]);
  const result = resultOf(message, [
    ["subtype", "success"],
    ["is_error", false],
    ["result", reply],
    ["origin", origin],
  ]);
  return { said: begun(message) + asked + answered, result };
}

/** A person's message is taken up only after one more turn of the program's own, so it waits through that one. */
function answerTo(input: string): string {
  const own = turnOf(BETWEEN);
  const result = resultOf(input, [
    ["subtype", "success"],
    ["is_error", false],
    ["result", ANSWER],
  ]);
  return own.said + own.result + begun(input) + result;
}

function yesTo(id: string): string {
  const response = Object.fromEntries([
    ["request_id", id],
    ["subtype", "success"],
    ["response", {}],
  ]);
  return `${JSON.stringify({ type: "control_response", response })}\n`;
}

function setUp(id: string): string {
  const [first, second] = REPLIES.map(turnOf);
  if (first === undefined || second === undefined) {
    throw new Error("two replies are needed");
  }
  return yesTo(id) + first.said + first.result + second.said + first.result + second.result;
}

/** The turn that was stopped ends as Claude Code ends one that was cut off while the model spoke. */
function stopped(id: string, held: string): string {
  const result = resultOf(held, [
    ["subtype", "error_during_execution"],
    ["is_error", true],
    ["terminal_reason", "aborted_streaming"],
  ]);
  return yesTo(id) + result;
}

async function program(): Promise<void> {
  let held: string | undefined;
  for await (const line of console) {
    const { type, request_id: id, request, uuid, message } = JSON.parse(line);
    if (type === "control_request" && request?.subtype === "initialize") {
      await Bun.stdout.write(setUp(id));
    }
    if (type === "control_request" && request?.subtype === "interrupt" && held !== undefined) {
      await Bun.stdout.write(stopped(id, held));
      held = undefined;
    }
    if (type === "user" && message?.content === HOLD) {
      held = uuid;
      await Bun.stdout.write(begun(uuid));
    } else if (type === "user") {
      await Bun.stdout.write(answerTo(uuid));
    }
  }
}

if (Bun.main === OWN_TURNS) {
  await program();
}

export { ANSWER, BETWEEN, HOLD, OWN_TURNS, REPLIES };
