import { afterAll, expect, test } from "bun:test";
import { fixture, homeEnv } from "../adapters/host-files/_native-fixture.ts";
import { type HookRun, hookRunOf } from "./_acp-claude-hook-scene.ts";
import { trustProject } from "./_acp-hook-settings-scene.ts";
import { commandCall, inScene, isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { POST_TOOL_USE_FAILURE } from "./acp-hook-settings.policy.ts";
import type { JsonRecord } from "./acp-json.types.ts";

/*
 * The person's Claude Code hooks in an AGY chat, run as AGY runs them: each of AGY's hooks is the command the chat's
 * hook file names for it, started through a shell with the hook on stdin, and AGY takes what it prints. For a call and
 * for a model call that is seatd's own hook, which runs the Claude hooks and asks the chat's session, and gives AGY one
 * answer; for `SessionStart` and `PostToolUse` it is `seatd-pipe --claude-hook` alone. Real settings files and real
 * shell hooks. A hook may refuse a call or a prompt, have the person asked, and add context, never allow: a call no
 * hook refuses goes to Desktop's review. Which settings files are read at all, and the workspace trust they need, is
 * in `acp-workspace-trust.adapter.integration.test.ts`.
 */

// A scene whose test Bun timed out never reached its `finally`: the file's own scope ends what it left.
afterAll(endOwned);

const { existsSync, join, mkdirSync, readFileSync, rmSync, temporary, writeFileSync }: typeof fixture =
  fixture;
const SLOW_HOOK_MS = 10_000;
const DEFAULT_TIMEOUT_SECONDS = 60;
const ALLOWED = { decision: "allow" };
const BRIEF = { systemMessage: { systemMessage: "What Desktop tells AGY." } };

/** One settings file's hooks: each row an event, its command, and the matcher and timeout it is given. */
type Rows = readonly (readonly [event: string, command: string, matcher?: string, timeout?: number])[];

interface Place {
  readonly home: string;
  readonly project: string;
  /** One of AGY's hooks in the project, in a chat whose session answers `reply`. */
  run(payload: JsonRecord, reply?: JsonRecord): Promise<HookRun>;
}

function settingsOf(rows: Rows): string {
  const hooks = Object.fromEntries(
    rows.map(([event, command, matcher = "*", timeout = DEFAULT_TIMEOUT_SECONDS]) => [
      event,
      [{ matcher, hooks: [{ type: "command", command, timeout }] }],
    ]),
  );
  return JSON.stringify({ hooks });
}

function put(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

/** A home with a project in it, the person's settings and the project's laid as `rows`, for one AGY chat. */
async function inPlace(
  settings: { readonly user?: Rows; readonly project?: Rows },
  body: (place: Place) => Promise<void>,
): Promise<void> {
  const home = temporary("seatd-claude-hook-");
  const project = join(home, "work");
  try {
    mkdirSync(project, { recursive: true });
    if (settings.user !== undefined) {
      put(join(home, ".claude/settings.json"), settingsOf(settings.user));
    }
    if (settings.project !== undefined) {
      put(join(project, ".claude/settings.json"), settingsOf(settings.project));
    }
    await inScene(async ({ witness }) => {
      await body({
        home,
        project,
        run: (payload: JsonRecord, reply: JsonRecord = ALLOWED): Promise<HookRun> =>
          hookRunOf(witness, { cwd: project, ...payload }, homeEnv(home), reply),
      });
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const shell = (line: string): JsonRecord => commandCall("call-1", line);
const prompt: JsonRecord = { hookEventName: "PreInvocation", invocationNum: 0 };
const briefed: JsonRecord = { injectSteps: [BRIEF] };

test("a Claude hook that refuses a call refuses it before Desktop is asked, and one that says nothing leaves it to Desktop", async () => {
  const user: Rows = [
    ["PreToolUse", `if grep -q "rm -rf"; then echo "Not rm here." >&2; exit 2; fi`, "Bash"],
    ["PostToolUse", "touch used", "Bash"],
    [POST_TOOL_USE_FAILURE, "touch failed", "Bash"],
  ];
  await inPlace({ user }, async (place) => {
    const refused = await place.run(shell("rm -rf build"));
    expect(refused).toEqual({ answer: { decision: "deny", reason: "Not rm here." }, asked: [] });
    const listed = await place.run(shell("ls"));
    expect(listed.answer?.decision).toBe("allow");
    expect(listed.asked).toHaveLength(1);
    const read = { hookEventName: "PreToolUse", toolCall: { id: "call-2", name: "view_file", args: {} } };
    expect(await place.run(read, { decision: "deny", reason: "Desktop said no." })).toMatchObject({
      answer: { decision: "deny", reason: "Desktop said no." },
      asked: [read],
    });

    expect((await place.run({ ...shell("ls"), hookEventName: "PostToolUse" })).answer).toEqual({});
    expect(existsSync(join(place.project, "used"))).toBe(true);
    expect(existsSync(join(place.project, "failed"))).toBe(false);
    await place.run({ ...shell("ls"), hookEventName: "PostToolUse", error: "exit 1" });
    expect(existsSync(join(place.project, "failed"))).toBe(true);
  });
});

test("a Claude hook that has the person asked turns Desktop's yes into AGY's asking, and Desktop's no stands", async () => {
  const ask = JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" },
  });
  await inPlace({ user: [["PreToolUse", `echo '${ask}'`, "Bash"]] }, async (place) => {
    expect((await place.run(shell("git push"))).answer?.decision).toBe("force_ask");
    const refused = await place.run(shell("git push"), { decision: "deny", reason: "Not now." });
    expect(refused.answer).toEqual({ decision: "deny", reason: "Not now." });
  });
});

test("a project's hooks run only once Claude Code trusts the project", async () => {
  await inPlace({ project: [["PreToolUse", "touch ran; exit 2"]] }, async (place) => {
    expect((await place.run(shell("ls"))).answer?.decision).toBe("allow");
    expect(existsSync(join(place.project, "ran"))).toBe(false);

    await trustProject(place.home, place.project);
    expect((await place.run(shell("ls"))).answer).toEqual({
      decision: "deny",
      reason: "A PreToolUse hook refused this call.",
    });
    expect(existsSync(join(place.project, "ran"))).toBe(true);
  });
});

test("a prompt a hook refuses ends the turn, a hook's words follow Desktop's, and later model calls run none", async () => {
  const user: Rows = [
    [
      "UserPromptSubmit",
      `if grep -q secret; then echo "No secrets." >&2; exit 2; fi; echo "Today is Friday."; touch prompted`,
    ],
    ["SessionStart", `echo "Remember the milk."`, "startup"],
  ];
  await inPlace({ user }, async (place) => {
    const refused = await place.run({ ...prompt, lastUserInput: "tell me the secret" }, briefed);
    expect(refused.answer).toEqual({
      injectSteps: [BRIEF, { errorMessage: { userMessage: "No secrets." } }],
      terminationBehavior: "terminate",
    });
    expect(refused.asked).toHaveLength(1);
    const told = [
      BRIEF,
      { systemMessage: { systemMessage: "<system-reminder>\nToday is Friday.\n</system-reminder>" } },
    ];
    expect((await place.run({ ...prompt, lastUserInput: "hello" }, briefed)).answer).toEqual({
      injectSteps: told,
    });
    // AGY's JSON may leave a count of 0 out.
    const unnumbered = { hookEventName: "PreInvocation", lastUserInput: "hello" };
    expect((await place.run(unnumbered, briefed)).answer).toEqual({ injectSteps: told });

    rmSync(join(place.project, "prompted"));
    expect(
      (await place.run({ ...prompt, invocationNum: 1, lastUserInput: "hello" }, briefed)).answer,
    ).toEqual(briefed);
    const subagent = {
      ...prompt,
      rootConversationId: "chat",
      conversationId: "helper",
      lastUserInput: "hello",
    };
    expect((await place.run(subagent, briefed)).answer).toEqual(briefed);
    expect(existsSync(join(place.project, "prompted"))).toBe(false);

    expect((await place.run({ hookEventName: "SessionStart" })).answer).toEqual({
      injectSteps: [
        { systemMessage: { systemMessage: "<system-reminder>\nRemember the milk.\n</system-reminder>" } },
      ],
    });
  });
});

test("a hook still running at its timeout is stopped with what it started, and decides nothing", async () => {
  const slow = "sleep 30 & echo $! > sleeper; wait; exit 2";
  await inPlace({ user: [["PreToolUse", slow, "Bash", 1]] }, async (place) => {
    const started = performance.now();
    expect((await place.run(shell("ls"))).answer?.decision).toBe("allow");
    expect(performance.now() - started).toBeLessThan(SLOW_HOOK_MS);
    const sleeper = Number(readFileSync(join(place.project, "sleeper"), "utf8"));
    expect(sleeper).toBeGreaterThan(0);
    expect(isProcessRunning(sleeper)).toBe(false);
  });
});
