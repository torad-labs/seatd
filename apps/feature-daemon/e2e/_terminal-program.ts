/*
 * A stand-in for a coding program at a terminal: an input box that it draws a while after it starts, a transcript it
 * keeps open, and one turn at a time. `hold` keeps its turn open until something more is said in it. The words it takes
 * the box away for, as a dialog does, are given back by any key. Ctrl-D leaves it.
 */

const COLUMNS = 80;
const START_MS = 700;
const RULE = "─".repeat(COLUMNS);
const PASTE_MARKS = ["\u001b[200~", "\u001b[201~"];
const ENTER = "\r";
const LEAVE = "\u0004";
const QUESTION = "Pick one: 1. this 2. that";

const folder = Bun.argv.at(-1) ?? "";
const transcript = Bun.file(`${folder}/${crypto.randomUUID()}.jsonl`).writer();
let draft = "";
let isHeld = false;
let isAsking = false;

function record(entry: Readonly<Record<string, unknown>>): void {
  transcript.write(`${JSON.stringify(entry)}\n`);
  transcript.flush();
}

function draw(): void {
  let body = `${RULE}\r\n❯ ${draft}\r\n${RULE}\r\n`;
  if (isAsking) {
    body = `${QUESTION}\r\n`;
  }
  process.stdout.write(`\u001b[2J\u001b[H${body}`);
}

function endTurn(reply: string): void {
  isHeld = false;
  record({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: reply }] } });
  record({ type: "system", subtype: "turn_duration" });
}

function take(text: string): void {
  record({ type: "user", message: { role: "user", content: text } });
  if (isHeld) {
    endTurn(`held for: ${text}`);
  } else if (text.startsWith("hold")) {
    isHeld = true;
  } else {
    endTurn(`echo: ${text}`);
  }
  isAsking = text.startsWith("ask");
}

function typed(keys: string): void {
  if (keys.includes(LEAVE)) {
    process.exit(0);
  }
  if (isAsking) {
    isAsking = false;
    return;
  }
  const plain = PASTE_MARKS.reduce((text, mark) => text.replaceAll(mark, ""), keys);
  const [line = "", ...rest] = plain.split(ENTER);
  draft += line;
  if (rest.length > 0) {
    const text = draft;
    draft = rest.join("");
    take(text);
  }
}

process.stdin.setRawMode(true);
await Bun.sleep(START_MS);
draw();
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  typed(decoder.decode(chunk, { stream: true }));
  draw();
}
