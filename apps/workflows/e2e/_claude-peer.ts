// A program that speaks Claude Code's stream. It holds the turn its brief opened until a second message joins it, and
// then answers with the text of both. The launcher, adapter, ledger and journal around it are the real ones.
const decoder = new TextDecoder();
const heard: string[] = [];
let tail = "";

function send(frame: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function finish(owner: string): void {
  const [brief = "{}", ...steers] = heard;
  const { prompt } = JSON.parse(brief);
  const result = JSON.stringify({ prompt, steer: steers.join(",") });
  send({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: result }] } });
  send(
    Object.fromEntries([
      ["type", "result"],
      ["subtype", "success"],
      ["uuid", crypto.randomUUID()],
      ["user_message_uuid", owner],
      ["session_id", "peer"],
      ["result", result],
    ]),
  );
}

let opener = "";
process.stdin.on("data", (chunk: Uint8Array) => {
  const lines = (tail + decoder.decode(chunk, { stream: true })).split("\n");
  tail = lines.pop() ?? "";
  for (const line of lines) {
    const { type, uuid, message } = JSON.parse(line);
    if (type === "user") {
      heard.push(message.content);
      send({ type, uuid, message });
      opener ||= uuid;
      if (heard.length > 1) {
        finish(opener);
      }
    }
  }
});
