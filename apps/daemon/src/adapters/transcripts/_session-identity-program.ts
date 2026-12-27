import { openSync, writeSync } from "node:fs";

const firstPath: string | undefined = process.env.FIRST_TRANSCRIPT;
const secondPath: string | undefined = process.env.SECOND_TRANSCRIPT;
if (firstPath === undefined || secondPath === undefined) {
  throw new Error("session writer requires its two transcript paths");
}
openSync(firstPath, "a");
const selected = openSync(secondPath, "a");
let input = "";
let sequence = "";
function draw(): void {
  Bun.stdout.write(`\x1b[2J\x1b[Hwriter-ready\r\n---\r\n> ${input}\r\n---\r\n`);
}
// Its input is being read before it says it is ready: Bun opens and closes a descriptor as a terminal's stream starts,
// which a session inspection made in that moment reads as a table that changed (seen on an Apple Silicon Mac in 10 of 10
// starts within 2 ms of the first draw, November 21, 2026), so a test that acts on "writer-ready" met it.
const reader = Bun.stdin.stream().getReader();
let next = reader.read();
draw();
for (let read = await next; !read.done; read = await next) {
  next = reader.read();
  const bytes = read.value;
  for (const character of new TextDecoder().decode(bytes)) {
    if (sequence !== "" || character === "\x1b") {
      sequence += character;
      if (sequence.endsWith("~")) {
        sequence = "";
      }
    } else if (character === "\x15") {
      input = "";
    } else if (character === "\r") {
      writeSync(
        selected,
        `${JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: input }] } })}\n`,
      );
      writeSync(
        selected,
        `${JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "chosen-session reply" }] } })}\n`,
      );
      input = "";
    } else {
      input += character;
    }
  }
  draw();
}
