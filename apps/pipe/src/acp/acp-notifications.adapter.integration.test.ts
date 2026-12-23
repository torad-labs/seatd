import { afterAll, expect, test } from "bun:test";
import type { ByteReader } from "../pipe/pipe-stream.types.ts";
import { controlLine } from "./_acp-fake.ts";
import { type End, endEach, endOwned, ownChild, ownFolder, waitFor } from "./_acp-owned-processes.ts";
import { inReconnectScene, runtimeEnvOf } from "./_acp-reconnect-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { parseJsonRecordLine, recordField, stringField } from "./acp-json.policy.ts";

afterAll(endOwned);
const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
/** The translator's notice when a person's turn ends and no step of `agy`'s transcript was ever read. */
const UNREAD = "transcript has not been read";

// Only the ACP peer is scripted. Its last notifications arrive between prompts, not as a prompt result.
const AGENT = `#!/usr/bin/env bun
const send = frame => console.log(JSON.stringify({jsonrpc:"2.0", ...frame}));
const update = (update, sessionId = "agent") => send({method:"session/update", params:{sessionId, update}});
for await (const line of console) {
  const {id, method, params} = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "session/new") {
    update({sessionUpdate:"session_info_update", title:"Opening"});
    update({sessionUpdate:"session_info_update", title:"Foreign opening"}, "elsewhere");
  }
  if (method === "session/prompt") {
    update({sessionUpdate:"session_info_update", title:"Working"});
    update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"Response from the program"}});
  }
  if (method === "session/set_config_option" && params.value === "next") {
    update({sessionUpdate:"session_info_update", title:"Foreign"}, "elsewhere");
    update({sessionUpdate:"session_info_update", title:"After prompt"});
    update({sessionUpdate:"available_commands_update",availableCommands:[
      {name:"ship", description:"Publish the build", input:{hint:"target"}}
    ]});
    update({sessionUpdate:"plan",entries:[{content:"Check output",status:"completed",priority:"high"}]});
    update({sessionUpdate:"job_notice",message:"Build ready",privateState:"not for display"});
    send({method:"notifications/message",params:{sessionId:"agent",data:"Process finished",level:"info"}});
  }
  send({id, result:{protocolVersion:1,sessionId:"agent",stopReason:"end_turn"}});
}
`;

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

/**
 * Desktop's lines: a message, and once its turn's result is in, a model switch, an effort, a refused write and a
 * settings read, so the switch's notifications come while the process is idle.
 */
async function fromTranslator(root: string, ends: End[]): Promise<readonly JsonRecord[]> {
  const agent = `${root}/agent`;
  await Bun.write(agent, AGENT);
  await Bun.$`chmod 700 ${agent}`.quiet();
  const child = Bun.spawn({
    cmd: [process.execPath, PIPE, "--acp", `--acp-bin=${agent}`, "--agy-reads=off"],
    cwd: root,
    env: runtimeEnvOf(root),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  ends.push(ownChild(child));
  const write = (lines: readonly JsonRecord[]): void => {
    child.stdin.write(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  };
  write([
    controlLine("init", { subtype: "initialize" }),
    { type: "user", message: { role: "user", content: "Run this" } },
  ]);
  const reader = child.stdout.getReader();
  const turn = await readUntil(reader, (line) => parseJsonRecordLine(line)?.type === "result");
  write([
    controlLine("switch", { subtype: "set_model", model: "claude-antigravity--next" }),
    controlLine("effort", { subtype: "apply_flag_settings", settings: { effortLevel: "high" } }),
    controlLine("bad", { subtype: "apply_flag_settings", settings: { effortLevel: "low", unknown: true } }),
    controlLine("read", { subtype: "get_settings" }),
  ]);
  await child.stdin.end();
  const [rest, stderr, code] = await Promise.all([
    readUntil(reader, () => false),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    throw new Error(`translator exited ${code}: ${stderr}`);
  }
  return `${turn}${rest}`
    .trim()
    .split("\n")
    .map((line) => {
      const frame = parseJsonRecordLine(line);
      if (frame === undefined) {
        throw new Error(`non-Desktop stdout: ${line}`);
      }
      return frame;
    });
}

test("Desktop receives only its process's notifications across open, prompt and idle, without a synthetic turn", async () => {
  const root = `/tmp/seatd-acp-notify-${crypto.randomUUID()}`;
  const ends: End[] = [ownFolder(root)];
  try {
    const frames = await fromTranslator(root, ends);
    const session = stringField(
      frames.find((frame) => frame.subtype === "init"),
      "session_id",
    );
    expect(session).toBeDefined();
    expect(frames.filter((frame) => frame.type === "result")).toHaveLength(1);
    const switchReply = frames.find((frame) => recordField(frame, "response")?.request_id === "switch");
    expect(recordField(switchReply, "response")?.subtype).toBe("success");
    const read = frames.find((frame) => recordField(frame, "response")?.request_id === "read");
    expect(read).toMatchObject({
      response: {
        subtype: "success",
        response: { applied: { model: "claude-antigravity--next", effort: "high" } },
      },
    });
    const bad = frames.find((frame) => recordField(frame, "response")?.request_id === "bad");
    expect(recordField(bad, "response")?.subtype).toBe("error");
    const events = frames.filter(
      (frame) =>
        frame.type === "system" &&
        ["session_title_changed", "commands_changed", "informational"].includes(String(frame.subtype)),
    );
    // The one notice of the translator's own: no step of agy's transcript was read when the turn ended.
    const unread = events.filter((frame) => String(frame.content).includes(UNREAD));
    expect(unread).toHaveLength(1);
    const agentEvents = events.filter((frame) => !unread.includes(frame));
    expect(agentEvents.map((frame) => frame.title ?? frame.content ?? frame.subtype)).toEqual([
      "Opening",
      "Working",
      "After prompt",
      "commands_changed",
      "[completed] Check output",
      "Build ready",
      "Process finished",
    ]);
    expect(events.every((frame) => frame.session_id === session && typeof frame.uuid === "string")).toBe(
      true,
    );
    expect(new Set(events.map((frame) => frame.uuid)).size).toBe(events.length);
    expect(events.find((frame) => frame.subtype === "commands_changed")?.commands).toContainEqual({
      name: "ship",
      description: "Publish the build",
      argumentHint: "target",
    });
    expect(frames.findIndex((frame) => frame.title === "After prompt")).toBeGreaterThan(
      frames.findIndex((frame) => frame.type === "result"),
    );
    expect(JSON.stringify(frames)).not.toContain("not for display");
  } finally {
    endEach(ends);
  }
});

test("an idle process loss reaches Desktop after the last notification, without another result", async () => {
  await inReconnectScene(async (scene) => {
    scene.say("First turn");
    await waitFor(() => scene.emitted.some((frame) => frame.type === "result"), "turn result", scene.isOver);
    await scene.agentSays({
      jsonrpc: "2.0",
      method: "notifications/message",
      params: { data: "Last update" },
    });
    scene.crashAgent(0);
    await waitFor(
      () =>
        scene.emitted.some((frame) => frame.content === "The connection to the agent closed unexpectedly."),
      "connection loss",
      scene.isOver,
    );
    const notices = scene.emitted.filter((frame) => frame.subtype === "informational");
    // Besides the translator's own notice, told once at the turn's end since no transcript step was read.
    expect(notices.filter((frame) => String(frame.content).includes(UNREAD))).toHaveLength(1);
    expect(
      notices.filter((frame) => !String(frame.content).includes(UNREAD)).map((frame) => frame.content),
    ).toEqual(["Last update", "The connection to the agent closed unexpectedly."]);
    expect(scene.emitted.filter((frame) => frame.type === "result")).toHaveLength(1);
  });
});
