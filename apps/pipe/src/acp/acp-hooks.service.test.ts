import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import { commandHook, INITIALIZE, settingsOf, startHooksScene, userLine } from "./_acp-hooks-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * Claude Code's settings hooks around an `agy` session, ported from Splice's DesktopAcpHooksTest: SessionStart before
 * `agy` starts and its CLAUDE_ENV_FILE exports in `agy`'s environment (Splice's `splice peer attach --hook`), a fresh
 * session announced as `startup` and a resumed one as `resume` (Splice's `/hooks/resume/door` script matches
 * `startup` only), PreToolUse and PostToolUse around each tool call with its id (Splice's `/hooks/foreground/door`),
 * Stop at each turn's end and SessionEnd at close, each with Claude Code's JSON payload.
 */

const DOOR_START = "/state/splice-door-start-hook.sh";
const PEER_ATTACH = "splice peer attach --harness agy --hook";
const FOREGROUND = "/state/splice-foreground-hook.sh";

const SPLICE_HOOKS: JsonRecord = settingsOf([
  ["SessionStart", [commandHook(DOOR_START, "startup"), commandHook(PEER_ATTACH)]],
  ["PreToolUse", [commandHook(FOREGROUND)]],
  ["PostToolUse", [commandHook(FOREGROUND)]],
  ["Stop", [commandHook("stop-hook")]],
  ["SessionEnd", [commandHook("end-hook")]],
]);

/** How long an async SessionEnd hook is held, far under the 1.5 s the end gives hooks. */
const HELD_MS = 50;

const TOOL_TURN: readonly JsonRecord[] = [
  {
    sessionUpdate: "tool_call",
    toolCallId: "t-fg",
    title: "Run ls",
    kind: "execute",
    status: "pending",
    rawInput: { command: "ls" },
  },
  {
    sessionUpdate: "tool_call_update",
    toolCallId: "t-fg",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "ok" } }],
  },
];

test("Desktop asking for the session's hooks, even before the session begins, is told those it runs", async () => {
  const scene = startHooksScene({ settings: SPLICE_HOOKS });
  scene.stdin.push(controlLine("hooks", { subtype: "get_hooks_listing" }));
  await waitUntil(() => findControlReply(scene.harness.emitted, "hooks") !== undefined, "the hooks listed");
  scene.stdin.end();
  await scene.running;
  const listing = recordField(
    recordField(findControlReply(scene.harness.emitted, "hooks"), "response"),
    "response",
  );
  expect(arrayField(listing, "hooks")).toMatchObject([
    { event: "PreToolUse", commandText: FOREGROUND },
    { event: "PostToolUse", commandText: FOREGROUND },
    { event: "SessionStart", matcher: "startup", commandText: DOOR_START },
    { event: "SessionStart", matcher: "", commandText: PEER_ATTACH },
    { event: "Stop", commandText: "stop-hook" },
    { event: "SessionEnd", commandText: "end-hook" },
  ]);
});

test("a session runs SessionStart, the foreground tool hooks, Stop and SessionEnd in order, in-process", async () => {
  const scene = startHooksScene({
    settings: SPLICE_HOOKS,
    argv: ["--model=claude-antigravity--gem-4-neon", "--session-id=s-1"],
    turnUpdates: [
      [
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me look." } },
        ...TOOL_TURN,
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "It lists " } },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "two files." } },
      ],
    ],
  });
  scene.stdin.push(INITIALIZE);
  scene.stdin.push(userLine("u-1", "hi"));
  await waitUntil(() => scene.harness.emitted.some((line) => line.type === "result"));
  scene.stdin.end();
  await scene.running;

  expect(scene.eventsRun()).toEqual([
    "SessionStart",
    "SessionStart",
    "PreToolUse",
    "PostToolUse",
    "Stop",
    "SessionEnd",
  ]);
  const [start] = scene.runs;
  expect(start?.payload).toEqual(
    wireObject([
      ["session_id", "s-1"],
      ["transcript_path", "/config/projects/p/s-1.jsonl"],
      ["cwd", "/workspace/project"],
      ["permission_mode", "default"],
      ["hook_event_name", "SessionStart"],
      ["source", "startup"],
    ]),
  );
  const tools = scene.runs.filter((run) => run.command === FOREGROUND).map((run) => run.payload);
  expect(tools.map((payload) => payload.tool_use_id)).toEqual(["t-fg", "t-fg"]);
  expect(stringField(tools[0], "tool_name")).toBe("Bash");
  expect(stringField(recordField(tools[0], "tool_input"), "command")).toBe("ls");
  expect(recordField(tools[1], "tool_response")).toEqual({ output: "ok" });
  const stop = scene.runs.find((run) => run.command === "stop-hook")?.payload;
  expect(stringField(stop, "last_assistant_message")).toBe("It lists two files.");
  expect(stop?.stop_hook_active).toBe(false);
  const end = scene.runs.at(-1)?.payload;
  expect([stringField(end, "hook_event_name"), stringField(end, "reason")]).toEqual(["SessionEnd", "other"]);
});

test("a resume skips the startup hook but still closes an unfinished tool before Stop", async () => {
  const scene = startHooksScene({
    settings: SPLICE_HOOKS,
    argv: ["--model=claude-antigravity--gem-4-neon", "--resume=s-1"],
    turnUpdates: [[TOOL_TURN[0] ?? {}]],
  });
  scene.stdin.push(INITIALIZE);
  scene.stdin.push(userLine("u-1", "hi"));
  await waitUntil(() => scene.harness.emitted.some((line) => line.type === "result"));
  scene.stdin.end();
  await scene.running;

  expect(scene.eventsRun()).toEqual(["SessionStart", "PreToolUse", "PostToolUse", "Stop", "SessionEnd"]);
  const post = scene.runs.find((run) => run.payload.hook_event_name === "PostToolUse")?.payload;
  expect(stringField(recordField(post, "tool_response"), "output")).toContain("still running");
  const starts = scene.runs.filter((run) => run.payload.hook_event_name === "SessionStart");
  expect(starts.map((run) => run.command)).toEqual([PEER_ATTACH]);
  const start = starts[0]?.payload;
  expect([stringField(start, "session_id"), stringField(start, "source")]).toEqual(["s-1", "resume"]);
});

test("SessionStart exports persist without the env file but its context reaches only the first prompt", async () => {
  const scene = startHooksScene({
    settings: SPLICE_HOOKS,
    answers: {
      [PEER_ATTACH]: {
        stdout: "Branch main has 2 unpushed commits.",
        envLines:
          "export SPLICE_PEER_NAME='agy-s1'\nexport SPLICE_PEER_KEY_FILE='/home/u/.splice/peers/agy-s1.key'\n",
      },
    },
  });
  scene.stdin.push(INITIALIZE);
  scene.stdin.push(userLine("u-1", "first"));
  scene.stdin.push(userLine("u-2", "second", { priority: "later" }));
  await waitUntil(() => scene.harness.emitted.filter((line) => line.type === "result").length === 2);
  scene.stdin.end();
  await scene.running;

  const peer = Object.fromEntries([
    ["SPLICE_PEER_NAME", "agy-s1"],
    ["SPLICE_PEER_KEY_FILE", "/home/u/.splice/peers/agy-s1.key"],
  ]);
  expect(scene.agyEnvs).toEqual([peer]);
  const start = scene.runs.find((run) => run.command === PEER_ATTACH);
  expect(start?.env.CLAUDE_ENV_FILE).toBe("/tmp/fake-env-1");
  expect(start?.env.CLAUDE_PROJECT_DIR).toBe("/workspace/project");
  expect(scene.removedEnvFiles).toEqual(["/tmp/fake-env-1"]);
  const stop = scene.runs.find((run) => run.command === "stop-hook");
  expect(stop?.env).toEqual({
    ...peer,
    ...Object.fromEntries([["CLAUDE_PROJECT_DIR", "/workspace/project"]]),
  });
  expect(stop?.env.CLAUDE_ENV_FILE).toBeUndefined();
  const given = scene.agy.calls.filter((call) => call.method === "prompt").map((call) => call.params);
  expect(JSON.stringify(given[0]?.context)).toContain("Branch main has 2 unpushed commits.");
  expect(JSON.stringify(given[0]?.prompt)).not.toContain("unpushed");
  expect(JSON.stringify(given[1])).not.toContain("unpushed");
});

test("tool hooks between turns carry the same minted session id as SessionStart and the live record", async () => {
  const scene = startHooksScene({ settings: SPLICE_HOOKS });
  scene.stdin.push(INITIALIZE);
  scene.stdin.push(userLine("u-1", "hi"));
  await waitUntil(() => scene.harness.emitted.some((line) => line.type === "result"));
  const between = TOOL_TURN.map((update) => ({ ...update, toolCallId: "t-bg" }));
  for (const update of between) {
    scene.agy.emit(updateOf(update));
  }
  await waitUntil(() => scene.runs.filter((run) => run.command === FOREGROUND).length === 2);
  scene.stdin.end();
  await scene.running;

  const init = scene.harness.emitted.find((line) => line.type === "system" && line.subtype === "init");
  const kept = stringField(init, "session_id") ?? "";
  const start = scene.runs.find((run) => run.command === DOOR_START)?.payload;
  expect(stringField(start, "session_id")).toBe(kept);
  expect(stringField(start, "transcript_path")).toBe(`/config/projects/p/${kept}.jsonl`);
  expect(scene.harness.records.map((record) => record.sessionId)).toEqual(
    scene.harness.records.map(() => kept),
  );

  const tools = scene.runs.filter((run) => run.command === FOREGROUND).map((run) => run.payload);
  expect(tools.map((payload) => [payload.hook_event_name, payload.tool_use_id, payload.session_id])).toEqual([
    ["PreToolUse", "t-bg", kept],
    ["PostToolUse", "t-bg", kept],
  ]);
});

test("a session with no settings hooks runs none and starts agy with nothing added", async () => {
  const scene = startHooksScene({ settings: {} });
  scene.stdin.push(INITIALIZE);
  scene.stdin.push(userLine("u-1", "hi"));
  await waitUntil(() => scene.harness.emitted.some((line) => line.type === "result"));
  scene.stdin.end();
  await scene.running;

  expect(scene.runs).toEqual([]);
  expect(scene.agyEnvs).toEqual([{}]);
});

test("an async SessionEnd hook gets its run at close, and close waits for it within the end's bound", async () => {
  const ran = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let isFinished = false;
  const asyncEnd = settingsOf([
    ["SessionEnd", [{ hooks: [{ type: "command", command: "end-async", async: true }] }]],
  ]);
  const scene = startHooksScene({
    settings: asyncEnd,
    answers: {
      "end-async": () => {
        ran.resolve();
        return {
          until: release.promise.then(() => {
            isFinished = true;
          }),
        };
      },
    },
  });
  scene.stdin.push(INITIALIZE);
  scene.stdin.push(userLine("u-1", "hi"));
  await waitUntil(() => scene.harness.emitted.some((line) => line.type === "result"));
  let isClosed = false;
  void scene.running
    .then(() => {
      isClosed = true;
    })
    .catch((error: unknown) => {
      reportError(error);
    });
  scene.stdin.end();
  await ran.promise;
  await Bun.sleep(HELD_MS);
  const wasClosedWhileRunning = isClosed;
  release.resolve();
  await scene.running;

  expect(scene.eventsRun()).toEqual(["SessionEnd"]);
  expect(wasClosedWhileRunning).toBe(false);
  expect(isFinished).toBe(true);
});
