import { expect, test } from "bun:test";
import { controlLine } from "../acp/_acp-fake.ts";
import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { bytesOfReadable, linesOfBytes } from "../acp/acp-files.adapter.ts";
import { arrayField, isJsonRecord, recordField, wireObject } from "../acp/acp-json.policy.ts";

/*
 * One turn through the real bridge and a Codex process: what Codex is given of Desktop's message and servers, and what
 * Desktop is shown of what Codex says. The Codex binary is a stub that notes what it was given, with what each file it
 * was told of holds, and says the lines of the test in its one turn. The lines are as codex-cli 0.170.0 sends them.
 */

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const CODEX_STUB = `const home = Bun.env.HOME;
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const threadId = "thread-1";
for await (const line of console) {
  const { id, method, params } = JSON.parse(line);
  if (method === "turn/start") {
    const paths = params.input.flatMap(({ text = "" }) => /: (\\/.+)\\]/.exec(text)?.[1] ?? []);
    const files = await Promise.all(paths.map((path) => Bun.file(path).text()));
    await Bun.write(home + "/given.json", JSON.stringify({ args: process.argv, input: params.input, paths, files }));
    send({ id, result: { turn: { id: "turn-1" } } });
    send({ method: "turn/started", params: { threadId, turn: { id: "turn-1", status: "inProgress", items: [] } } });
    for (const said of await Bun.file(home + "/says.json").json()) send(said);
    send({ method: "turn/completed", params: { threadId, turn: { id: "turn-1", status: "completed" } } });
  } else if (id !== undefined && method !== undefined) {
    send({ id, result: method.startsWith("thread/") ? { thread: { id: threadId } } : {} });
  }
}
`;
const SERVER_FLAG = /^mcp_servers\.(?<name>.+)\.(?:command|url)=/u;
const MAIN = { threadId: "thread-1", turnId: "turn-1" };
const HELPER = { threadId: "thread-helper", turnId: "turn-helper" };

/** What Codex was given: its launch arguments, the turn's input, and the files that input names. */
interface Given {
  readonly args: readonly string[];
  readonly input: readonly JsonRecord[];
  readonly paths: readonly string[];
  readonly files: readonly string[];
}

interface Turn {
  readonly given: Given;
  /** Every line Desktop was sent, up to the turn's result. */
  readonly shown: readonly JsonRecord[];
  /** Whether a file Codex was told of is still there once the session has ended. */
  readonly isFileLeft: boolean;
}

async function shownUntilResult(lines: AsyncIterator<string>): Promise<readonly JsonRecord[]> {
  const next = await lines.next();
  if (next.done === true) {
    throw new Error("the bridge ended before the turn's result");
  }
  const frame: JsonRecord = JSON.parse(next.value);
  if (frame.type === "result") {
    return [frame];
  }
  return [frame, ...(await shownUntilResult(lines))];
}

function startBridge(home: string): Bun.Subprocess<"pipe", "pipe", "ignore"> {
  const env = Object.fromEntries([
    ["HOME", home],
    ["XDG_RUNTIME_DIR", home],
    ["PATH", process.env.PATH ?? "/usr/bin:/bin"],
  ]);
  return Bun.spawn([process.execPath, PIPE, "--codex", `--codex-bin=${home}/codex`, "--session-id=fixture"], {
    cwd: home,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
}

/** Sends `content` to a session given `servers`, whose Codex says `says` in the turn, and ends the session. */
async function turnOf(scene: {
  readonly content?: JsonValue;
  readonly servers?: JsonRecord;
  readonly says?: readonly JsonRecord[];
}): Promise<Turn> {
  const { content = "Go on", servers = {}, says = [] } = scene;
  const home = `/tmp/seatd-codex-turn-${crypto.randomUUID()}`;
  await Bun.write(`${home}/codex`, `#!${process.execPath}\n${CODEX_STUB}`);
  await Bun.write(`${home}/says.json`, JSON.stringify(says));
  await Bun.spawn(["chmod", "0700", `${home}/codex`]).exited;
  const bridge = startBridge(home);
  try {
    const initialize = controlLine("init", { subtype: "initialize", mcpServers: servers });
    const message = { type: "user", uuid: "u-1", message: { role: "user", content } };
    bridge.stdin.write(`${JSON.stringify(initialize)}\n${JSON.stringify(message)}\n`);
    bridge.stdin.flush();
    const shown = await shownUntilResult(linesOfBytes(bytesOfReadable(bridge.stdout)));
    await bridge.stdin.end();
    await bridge.exited;
    const given: Given = await Bun.file(`${home}/given.json`).json();
    const left = await Promise.all(given.paths.map((path) => Bun.file(path).exists()));
    return { given, shown, isFileLeft: left.includes(true) };
  } finally {
    if (bridge.exitCode === null && bridge.signalCode === null) {
      bridge.kill("SIGKILL");
      await bridge.exited;
    }
    await Bun.spawn(["rm", "-rf", home]).exited;
  }
}

/** The blocks of the answer Desktop was sent, in order: `text`, or `tool_use` for a card. */
function answerOf({ shown }: Turn, type: "text" | "tool_use"): readonly JsonRecord[] {
  return shown
    .filter((line) => line.type === "assistant")
    .flatMap((line) => arrayField(recordField(line, "message"), "content"))
    .filter(isJsonRecord)
    .filter((block) => block.type === type);
}

function sourceOf(mediaType: string, text: string): JsonRecord {
  return wireObject([
    ["type", "base64"],
    ["media_type", mediaType],
    ["data", btoa(text)],
  ]);
}

test("an attached image reaches Codex as one, a linked one as its link, and a document as a file for the session", async () => {
  const { given, isFileLeft } = await turnOf({
    content: [
      { type: "text", text: "Compare these" },
      { type: "image", source: sourceOf("image/png", "a picture") },
      { type: "image", source: { type: "url", url: "https://example.test/a.png" } },
      { type: "document", title: "report.pdf", source: sourceOf("application/pdf", "a report") },
    ],
  });
  expect(given.input).toEqual([
    { type: "text", text: "Compare these" },
    { type: "image", url: `data:image/png;base64,${btoa("a picture")}` },
    { type: "text", text: expect.stringContaining("https://example.test/a.png") },
    { type: "text", text: expect.stringContaining('"report.pdf" (application/pdf): /') },
  ]);
  expect(given.files).toEqual(["a report"]);
  expect(isFileLeft).toBe(false);
});

test("a server is given to Codex under a name it takes, and its calls and questions come back under Desktop's", async () => {
  const call = { type: "mcpToolCall", id: "call-1", server: "a_b_2", tool: "open", arguments: {} };
  const turn = await turnOf({
    servers: wireObject([
      ["a.b", { command: "/bin/one" }],
      ["a_b", { command: "/bin/two" }],
      ["Claude Browser", { type: "sdk" }],
    ]),
    says: [
      { method: "item/started", params: { ...MAIN, item: { ...call, status: "inProgress" } } },
      { method: "item/completed", params: { ...MAIN, item: { ...call, status: "completed" } } },
      {
        id: "question-1",
        method: "mcpServer/elicitation/request",
        params: {
          ...MAIN,
          serverName: "Claude_Browser",
          message: "Which page?",
          mode: "form",
          requestedSchema: { type: "object", properties: {} },
        },
      },
    ],
  });
  const names = turn.given.args.flatMap((flag) => SERVER_FLAG.exec(flag)?.groups?.name ?? []);
  expect(names).toEqual(["a_b_2", "a_b", "Claude_Browser"]);
  expect(answerOf(turn, "tool_use")).toMatchObject([{ name: "mcp__a_b__open" }]);
  const question = turn.shown
    .map((line) => recordField(line, "request"))
    .find((request) => request?.subtype === "elicitation");
  expect(question?.mcp_server_name).toBe("Claude Browser");
});

test("a file Codex creates is drawn as written, and one it changes as edited", async () => {
  const change = (id: string, kind: JsonRecord): JsonRecord => ({
    method: "item/started",
    params: {
      ...MAIN,
      item: {
        type: "fileChange",
        id,
        status: "inProgress",
        changes: [{ path: `/work/${id}.ts`, kind, diff: "export {};\n" }],
      },
    },
  });
  const update = wireObject([
    ["type", "update"],
    ["move_path", null],
  ]);
  const turn = await turnOf({ says: [change("new", { type: "add" }), change("old", update)] });
  expect(answerOf(turn, "tool_use")).toMatchObject([
    {
      name: "Write",
      input: wireObject([
        ["file_path", "/work/new.ts"],
        ["content", "export {};\n"],
      ]),
    },
    { name: "Edit", input: wireObject([["file_path", "/work/old.ts"]]) },
  ]);
});

test("a subagent's words and its own compaction stay out of the session's answer", async () => {
  const compaction = { id: "compaction-1", type: "contextCompaction" };
  const turn = await turnOf({
    says: [
      { method: "item/agentMessage/delta", params: { ...MAIN, delta: "Mac passed." } },
      { method: "item/agentMessage/delta", params: { ...HELPER, delta: "The helper says." } },
      { method: "item/reasoning/summaryTextDelta", params: { ...HELPER, delta: "The helper thinks." } },
      { method: "item/completed", params: { ...HELPER, item: compaction } },
      { method: "thread/compacted", params: HELPER },
      { method: "item/agentMessage/delta", params: { ...MAIN, delta: " Linux next." } },
    ],
  });
  expect(answerOf(turn, "text")).toEqual([{ type: "text", text: "Mac passed. Linux next." }]);
  const all = JSON.stringify(turn.shown);
  expect(all).not.toContain("The helper");
  expect(all).not.toContain("compact_boundary");
});
