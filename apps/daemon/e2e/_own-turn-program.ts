// A stand-in for a program that speaks Claude Code's stream and begins turns itself, as Claude Code does when a
// plugin submits a prompt: it answers `initialize` with its yes and then says two turns nobody's input opened. Each is
// a message of its own, the line that answers it, and the result, which all name that message. Between the second
// turn's answer and its result it says the first turn's result again, as history coming by a second time. A person's
// message it answers only after one more turn of its own, as a plugin's prompt that came first would have it.
const OWN_TURNS: string = import.meta.path;
const REPLIES: readonly string[] = ["the first reply", "the second reply"];
const BETWEEN = "a reply of its own first";
const ANSWER = "the answer to the person";

function lineOf(fields: readonly (readonly [string, unknown])[]): string {
  return `${JSON.stringify(Object.fromEntries(fields))}\n`;
}

/** The lines of one turn the program began: its own message, the answer, and the result that ends it. */
function turnOf(reply: string): { readonly said: string; readonly result: string } {
  const message = crypto.randomUUID();
  const names: readonly (readonly [string, unknown])[] = [
    ["parent_tool_use_id", null],
    ["user_message_uuid", message],
    ["user_message_uuids", [message]],
  ];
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
    ...names,
    ["message", { role: "assistant", content: [{ type: "text", text: reply }] }],
  ]);
  const result = lineOf([
    ["type", "result"],
    ["subtype", "success"],
    ["uuid", crypto.randomUUID()],
    ["is_error", false],
    ["result", reply],
    ["origin", origin],
    ...names,
  ]);
  return { said: asked + answered, result };
}

/** A person's message is taken up only after one more turn of the program's own, so it waits through that one. */
function answerTo(input: string): string {
  const own = turnOf(BETWEEN);
  const names: readonly (readonly [string, unknown])[] = [
    ["parent_tool_use_id", null],
    ["user_message_uuid", input],
    ["user_message_uuids", [input]],
  ];
  const taken = lineOf([
    ["type", "user"],
    ["uuid", input],
    ["parent_tool_use_id", null],
    ["isReplay", true],
  ]);
  const result = lineOf([
    ["type", "result"],
    ["subtype", "success"],
    ["uuid", crypto.randomUUID()],
    ["is_error", false],
    ["result", ANSWER],
    ...names,
  ]);
  return own.said + own.result + taken + result;
}

function setUp(id: string): string {
  const response = Object.fromEntries([
    ["request_id", id],
    ["subtype", "success"],
    ["response", {}],
  ]);
  const [first, second] = REPLIES.map(turnOf);
  if (first === undefined || second === undefined) {
    throw new Error("two replies are needed");
  }
  const yes = `${JSON.stringify({ type: "control_response", response })}\n`;
  return yes + first.said + first.result + second.said + first.result + second.result;
}

async function program(): Promise<void> {
  for await (const line of console) {
    const { type, request_id: id, request, uuid } = JSON.parse(line);
    if (type === "control_request" && request?.subtype === "initialize") {
      await Bun.stdout.write(setUp(id));
    }
    if (type === "user") {
      await Bun.stdout.write(answerTo(uuid));
    }
  }
}

if (Bun.main === OWN_TURNS) {
  await program();
}

export { ANSWER, BETWEEN, OWN_TURNS, REPLIES };
