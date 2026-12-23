import { afterAll, expect, test } from "bun:test";
import type { ByteReader } from "../pipe/pipe-stream.types.ts";
import { controlLine } from "./_acp-fake.ts";
import { agyLogIn, layFakeAgy } from "./_acp-fake-agy-control.adapter.ts";
import { type End, endEach, endOwned, ownChild, ownFolder, waitFor } from "./_acp-owned-processes.ts";
import { inReconnectScene, runtimeEnvOf } from "./_acp-reconnect-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, parseJsonRecordLine, recordField } from "./acp-json.policy.ts";

afterAll(endOwned);
const NEXT_MODEL = "claude-antigravity--gem-4-argon";
const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
/** Reads on until a whole line passes `isLast`, or the stream ends, and returns what it read. */
async function readUntil(reader: ByteReader, isLast: (line: string) => boolean): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  while (!text.split("\n").some(isLast)) {
    const chunk = await reader.read();
    if (chunk.done) {
      return text;
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  return text;
}

/** What Desktop was told by a translator, and how its last `agy` was started. */
interface Told {
  readonly frames: readonly JsonRecord[];
  readonly args: readonly unknown[];
}

/**
 * Desktop's lines: a message, and once its turn's result is in, a model, an effort, a refused write and a settings
 * read, all while `agy` is idle; then a second message.
 */
async function fromTranslator(root: string, ends: End[]): Promise<Told> {
  const agy = await layFakeAgy(root, { reply: "Response from the program" });
  const child = Bun.spawn({
    cmd: [process.execPath, PIPE, "--agy", `--agy-bin=${agy}`],
    cwd: root,
    env: runtimeEnvOf(root),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  ends.push(ownChild(child));
  const stderr = new Response(child.stderr).text();
  const write = (lines: readonly JsonRecord[]): void => {
    child.stdin.write(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  };
  const isResult = (line: string): boolean => parseJsonRecordLine(line)?.type === "result";
  write([
    controlLine("init", { subtype: "initialize" }),
    { type: "user", message: { role: "user", content: "Run this" } },
  ]);
  const reader = child.stdout.getReader();
  const first = await readUntil(reader, isResult);
  write([
    controlLine("switch", { subtype: "set_model", model: NEXT_MODEL }),
    controlLine("effort", { subtype: "apply_flag_settings", settings: { effortLevel: "high" } }),
    controlLine("bad", { subtype: "apply_flag_settings", settings: { effortLevel: "low", unknown: true } }),
    controlLine("read", { subtype: "get_settings" }),
  ]);
  const idle = await readUntil(
    reader,
    (line) => recordField(parseJsonRecordLine(line), "response")?.request_id === "read",
  );
  write([{ type: "user", message: { role: "user", content: "And this" } }]);
  const second = await readUntil(reader, isResult);
  await child.stdin.end();
  const [rest, code] = await Promise.all([readUntil(reader, () => false), child.exited]);
  if (code !== 0) {
    throw new Error(`translator exited ${code}: ${await stderr}`);
  }
  const started = (await agyLogIn(root)).findLast((entry) => entry.event === "started");
  const frames = [first, idle, second, rest]
    .join("")
    .trim()
    .split("\n")
    .map((line) => {
      const frame = parseJsonRecordLine(line);
      if (frame === undefined) {
        throw new Error(`non-Desktop stdout: ${line}`);
      }
      return frame;
    });
  return { frames, args: arrayField(started, "args") };
}

test("a model and an effort chosen while agy is idle begin no turn, are told as they are set, and run the next message", async () => {
  const root = `/tmp/seatd-acp-notify-${crypto.randomUUID()}`;
  const ends: End[] = [ownFolder(root)];
  try {
    const { frames, args } = await fromTranslator(root, ends);
    expect(frames.filter((frame) => frame.type === "result")).toHaveLength(2);
    const replyTo = (id: string): JsonRecord | undefined =>
      frames.find((frame) => recordField(frame, "response")?.request_id === id);
    expect(recordField(replyTo("switch"), "response")?.subtype).toBe("success");
    expect(replyTo("read")).toMatchObject({
      response: { subtype: "success", response: { applied: { model: NEXT_MODEL, effort: "high" } } },
    });
    expect(recordField(replyTo("bad"), "response")?.subtype).toBe("error");
    // `agy` takes them only as it starts, so the next message goes to one started with them on the conversation.
    expect(args).toContain("--conversation");
    expect(args[args.indexOf("--model") + 1]).toBe("gemini-4-argon");
    expect(args[args.indexOf("--effort") + 1]).toBe("high");
  } finally {
    endEach(ends);
  }
});

test("an idle process loss reaches Desktop once, without another result", async () => {
  await inReconnectScene(async (scene) => {
    await scene.begin("First turn");
    await scene.endTurn();
    scene.crashAgy(0);
    await waitFor(
      () =>
        scene.emitted.some((frame) => frame.content === "The connection to the agent closed unexpectedly."),
      "connection loss",
      scene.isOver,
    );
    const closed = scene.emitted.filter(
      (frame) => frame.content === "The connection to the agent closed unexpectedly.",
    );
    expect(closed).toHaveLength(1);
    expect(scene.emitted.filter((frame) => frame.type === "result")).toHaveLength(1);
  });
});
