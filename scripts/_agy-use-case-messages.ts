// The chat in which the person types: a streamed answer, a picture, and messages sent while an answer is being written.

import { stringField, wireObject } from "../apps/pipe/src/acp/acp-json.policy.ts";
import type { JsonRecord } from "../apps/pipe/src/acp/acp-json.types.ts";
import type { Desk } from "./_agy-use-case-desk.ts";
import { Flow, needs, type Run } from "./_agy-use-case-flow.ts";

const LINES = 30;
const FEWEST_PIECES = 4;
/** How long an answer is let run before the person does something, and how soon after typing AGY holds a message. */
const WRITING_MS = 2500;
const HELD_MS = 1500;
const BACK_MS = 8000;
const START_MS = 45_000;
const SHOWN_CHARS = 300;
const BACK = ["cancelled", "discarded", "refused"];
const PICTURE = new URL("./_red-square.png", import.meta.url);

const story = (about: string): string =>
  `Without using any tools, write a 2500 word story about ${about}. Start at once.`;

/** An answer that is being written, and the message it answers. */
async function writing(desk: Desk, about: string): Promise<string> {
  const uuid = desk.type({ content: story(about) });
  await desk.state(uuid, ["started"], START_MS);
  await Bun.sleep(WRITING_MS);
  return uuid;
}
async function queue(desk: Desk, content: string): Promise<string> {
  const uuid = desk.type({ content, isNext: true });
  await Bun.sleep(HELD_MS);
  return uuid;
}
function filled(desk: Desk, from: number): string[] {
  return desk.asked
    .slice(from)
    .filter((request) => request.subtype === "ui_prompt_fill")
    .map((request) => stringField(request, "text") ?? "");
}

async function plain(flow: Flow): Promise<void> {
  const { desk } = flow;
  await flow.step("streams an answer while it is written", async () => {
    const from = desk.frames.length;
    const said = await desk.reply("Without using any tools, write 150 words about a harbor cat.");
    const pieces = desk.piecesFrom(from);
    needs(pieces.length >= FEWEST_PIECES, `${said.length} characters came in ${pieces.length} piece(s)`);
    return `${pieces.length} pieces`;
  });
  await flow.step("takes a picture", async () => {
    const image = wireObject([
      ["type", "image"],
      [
        "source",
        wireObject([
          ["type", "base64"],
          ["media_type", "image/png"],
          ["data", (await Bun.file(PICTURE).bytes()).toBase64()],
        ]),
      ],
    ]);
    const said = await desk.reply([{ type: "text", text: "Say only the colour of this picture." }, image]);
    needs(said.toLowerCase().includes("red"), `answered: ${said}`);
    return said;
  });
  await flow.step("takes a message of many lines", async () => {
    const lines = Array.from({ length: LINES }, (_, at) => `line ${at + 1}`).join("\n");
    const said = await desk.reply(`Here is a list:\n${lines}\nSay only the last line of the list.`);
    needs(said.includes(`line ${LINES}`), `answered: ${said}`);
    return said;
  });
  await flow.step("takes tabs, other line ends and blank lines", async () => {
    const said = await desk.reply("\n\tif (x) {\r\n\t\tgo();\r\n\t}\r\n\nSay only TABS.\n\n");
    needs(said.includes("TABS"), `answered: ${said}`);
    return said;
  });
  await commands(flow);
}

async function commands(flow: Flow): Promise<void> {
  const { desk } = flow;
  await flow.step("answers a command of AGY's with what AGY shows", async () => {
    const said = await desk.reply("/help");
    needs(said.includes("Antigravity"), `answered: ${said}`);
    return said.slice(0, SHOWN_CHARS);
  });
  await flow.step("says that AGY has no such command, and goes on", async () => {
    const said = await desk.reply("/nosuchcommand");
    needs(said.includes("Unknown command"), `answered: ${said}`);
    const next = await desk.reply("Say only CLEAN.");
    needs(next.includes("CLEAN"), `then answered: ${next}`);
    return said;
  });
  await flow.step("makes the chat's history shorter", async () => await desk.reply("/compact"));
}

async function stopped(flow: Flow): Promise<void> {
  const { desk } = flow;
  let held: string[] = [];
  let answered = "";
  const began = desk.frames.length;
  await flow.step("says that AGY keeps a queued message asked back alone", async () => {
    answered = await writing(desk, "a lighthouse keeper");
    held = [
      await queue(desk, "Say only ALPHA."),
      await queue(desk, "Say only BRAVO."),
      await queue(desk, "Say only CHARLIE."),
    ];
    const answer = await desk.request(
      wireObject([
        ["subtype", "cancel_async_message"],
        ["message_uuid", held.at(-1)],
      ]),
    );
    needs(answer.cancelled === false, `it answered ${JSON.stringify(answer)}`);
    return JSON.stringify(answer);
  });
  await flow.step("Stop puts the queued messages back in the box, together", async () => {
    const from = desk.asked.length;
    await desk.request(
      wireObject([
        ["subtype", "interrupt"],
        ["cancel_loop_wakeups", true],
      ]),
    );
    await Promise.all(held.map(async (uuid) => await desk.state(uuid, BACK, BACK_MS)));
    await Bun.sleep(HELD_MS);
    const texts = filled(desk, from);
    needs(
      texts.length === 1 && texts[0]?.trim() === "Say only ALPHA.\nSay only BRAVO.\nSay only CHARLIE.",
      `the box was given ${JSON.stringify(texts)}`,
    );
    return JSON.stringify(texts);
  });
  await flow.step("a stopped answer ends as stopped and keeps its text", async () => {
    const end = await desk.end(answered, BACK_MS);
    // By this field Desktop tells a turn the person stopped from one that failed.
    const why = stringField(end, "terminal_reason") ?? "";
    needs(why === "aborted_streaming", `it ended as ${JSON.stringify(end).slice(0, SHOWN_CHARS)}`);
    const text = desk.blocks(began, "text").map((block) => stringField(block, "text") ?? "");
    needs(text.join("").length > 0, "what AGY had written by then was not kept");
    return why;
  });
  await flow.step("answers the next message after a Stop, and nothing else", async () => {
    const said = (await desk.reply("Say only DELTA.")).trim();
    needs(said === "DELTA" || said === "DELTA.", `answered: ${said}`);
    return said;
  });
}

async function early(flow: Flow): Promise<void> {
  const { desk } = flow;
  await flow.step("a Stop right after a message is sent stops that message", async () => {
    const uuid = desk.type({ content: story("a ferry pilot") });
    const answer = await desk.request({ subtype: "interrupt" });
    needs(answer.interrupted === true, `it answered ${JSON.stringify(answer)}`);
    await Promise.any([desk.state(uuid, BACK, BACK_MS), desk.end(uuid, BACK_MS)]);
    const said = await desk.reply("Say only INDIA.");
    needs(said.includes("INDIA"), `then answered: ${said}`);
    return JSON.stringify(answer);
  });
}

async function queued(flow: Flow, other: string): Promise<void> {
  const { desk } = flow;
  await flow.step("Send now hands AGY the queued message, and both answers end", async () => {
    const answered = await writing(desk, "a clock maker");
    const uuid = await queue(desk, "Stop the story. Say only FOXTROT.");
    await desk.request(
      wireObject([
        ["subtype", "interrupt"],
        ["send_now", true],
        ["message_uuid", uuid],
      ]),
    );
    const result = stringField(await desk.end(uuid), "result") ?? "";
    // AGY takes it at its next break: a step it finished, or the end of what it was writing.
    await desk.end(answered, BACK_MS);
    needs(result.includes("FOXTROT"), `answered: ${result}`);
    return result.trim();
  });
  await flow.step("switches the model while it answers, and sends what was queued", async () => {
    await writing(desk, "a glass blower");
    const two = [await queue(desk, "Say only GOLF."), await queue(desk, "Say only HOTEL.")];
    const switched: JsonRecord = await desk.request({ subtype: "set_model", model: other });
    await Promise.all(two.map(async (uuid) => await desk.state(uuid, ["started"], START_MS * 2)));
    // AGY takes what was queued as one message and answers once: the answer is the last one's.
    const result = stringField(await desk.end(two.at(-1) ?? ""), "result") ?? "";
    needs(result.includes("HOTEL"), `answered: ${result}`);
    return `${stringField(switched, "requested_model")}: ${result.trim()}`;
  });
}

async function repeated(flow: Flow): Promise<void> {
  const { desk } = flow;
  await flow.step("starts both of two queued messages with the same words", async () => {
    await writing(desk, "a bell founder");
    const two = [await queue(desk, "Say only ECHO."), await queue(desk, "Say only ECHO.")];
    await Promise.all(two.map(async (uuid) => await desk.state(uuid, ["started"], START_MS * 2)));
    const result = stringField(await desk.end(two.at(-1) ?? ""), "result") ?? "";
    needs(result.includes("ECHO"), `answered: ${result}`);
    return result.trim();
  });
  await flow.step("goes on in the same window once the chat is cleared", async () => {
    await desk.reply("Remember the word MAGPIE. Say only OK.");
    await desk.reply("/clear");
    const said = await desk.reply("Say the word I asked you to remember, or only NONE if there is none.");
    needs(said.includes("NONE"), `answered: ${said}`);
    return said;
  });
}

async function messagesFlow(run: Run): Promise<void> {
  const flow = new Flow("messages", run);
  const desk = flow.start();
  await flow.opening("opens, and answers a message sent before it had", async () => {
    const [, said] = await Promise.all([desk.open(), desk.reply("Say only EARLY.")]);
    needs(said.includes("EARLY"), `answered: ${said}`);
    return said;
  });
  await plain(flow);
  await stopped(flow);
  await early(flow);
  await queued(flow, run.other);
  await repeated(flow);
  await desk.close();
}

export { messagesFlow };
