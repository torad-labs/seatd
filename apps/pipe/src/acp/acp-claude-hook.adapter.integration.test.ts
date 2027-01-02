import { afterAll, expect, test } from "bun:test";
import { fixture, homeEnv } from "../adapters/host-files/_native-fixture.ts";
import { claudeHookAnswer } from "./_acp-claude-hook-scene.ts";
import { trustProject } from "./_acp-hook-settings-scene.ts";
import { commandCall, inScene } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { POST_TOOL_USE_FAILURE } from "./acp-hook-settings.policy.ts";
import type { JsonRecord } from "./acp-json.types.ts";

/*
 * The person's Claude Code hooks in an AGY chat, run as AGY runs them: the chat's hook file names
 * `seatd-pipe --claude-hook`, a shell starts it with one of AGY's hooks on stdin, and AGY takes what it prints. Real
 * settings files and real shell hooks. A hook may refuse a call or a prompt and add context, never allow: with
 * nothing to say of a call there is no answer, so the call stays with AGY's own asking. Which settings files are read
 * at all, and the workspace trust they need, is in `acp-workspace-trust.adapter.integration.test.ts`.
 */

// A scene whose test Bun timed out never reached its `finally`: the file's own scope ends what it left.
afterAll(endOwned);

const { existsSync, join, mkdirSync, rmSync, temporary, writeFileSync }: typeof fixture = fixture;
const SLOW_HOOK_MS = 10_000;
const DEFAULT_TIMEOUT_SECONDS = 60;

/** One settings file's hooks: each row an event, its command, and the matcher and timeout it is given. */
type Rows = readonly (readonly [event: string, command: string, matcher?: string, timeout?: number])[];

interface Place {
  readonly home: string;
  readonly project: string;
  /** What AGY is answered for one of its hooks in the project; `undefined` when it is given no answer. */
  answer(payload: JsonRecord): Promise<JsonRecord | undefined>;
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
        answer: (payload: JsonRecord): Promise<JsonRecord | undefined> =>
          claudeHookAnswer(witness, { cwd: project, ...payload }, homeEnv(home)),
      });
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const shell = (line: string): JsonRecord => commandCall("call-1", line);
const prompt = { hookEventName: "PreInvocation", invocationNum: 0 };

test("a Claude hook that refuses a call refuses it in AGY, and one that says nothing leaves the call to AGY", async () => {
  const user: Rows = [
    ["PreToolUse", `if grep -q "rm -rf"; then echo "Not rm here." >&2; exit 2; fi`, "Bash"],
    ["PostToolUse", "touch used", "Bash"],
    [POST_TOOL_USE_FAILURE, "touch failed", "Bash"],
  ];
  await inPlace({ user }, async (place) => {
    expect(await place.answer(shell("rm -rf build"))).toEqual({ decision: "deny", reason: "Not rm here." });
    expect(await place.answer(shell("ls"))).toBeUndefined();
    const read = { hookEventName: "PreToolUse", toolCall: { id: "call-2", name: "view_file", args: {} } };
    expect(await place.answer(read)).toBeUndefined();

    expect(await place.answer({ ...shell("ls"), hookEventName: "PostToolUse" })).toEqual({});
    expect(existsSync(join(place.project, "used"))).toBe(true);
    expect(existsSync(join(place.project, "failed"))).toBe(false);
    expect(await place.answer({ ...shell("ls"), hookEventName: "PostToolUse", error: "exit 1" })).toEqual({});
    expect(existsSync(join(place.project, "failed"))).toBe(true);
  });
});

test("a project's hooks run only once Claude Code trusts the project", async () => {
  await inPlace({ project: [["PreToolUse", "touch ran; exit 2"]] }, async (place) => {
    expect(await place.answer(shell("ls"))).toBeUndefined();
    expect(existsSync(join(place.project, "ran"))).toBe(false);

    await trustProject(place.home, place.project);
    expect(await place.answer(shell("ls"))).toEqual({
      decision: "deny",
      reason: "A PreToolUse hook refused this call.",
    });
    expect(existsSync(join(place.project, "ran"))).toBe(true);
  });
});

test("a prompt a hook refuses ends the turn, a hook's words reach the model, and later model calls run none", async () => {
  const user: Rows = [
    [
      "UserPromptSubmit",
      `if grep -q secret; then echo "No secrets." >&2; exit 2; fi; echo "Today is Friday."; touch prompted`,
    ],
    ["SessionStart", `echo "Remember the milk."`, "startup"],
  ];
  await inPlace({ user }, async (place) => {
    expect(await place.answer({ ...prompt, lastUserInput: "tell me the secret" })).toEqual({
      injectSteps: [{ errorMessage: { userMessage: "No secrets." } }],
      terminationBehavior: "terminate",
    });
    expect(await place.answer({ ...prompt, lastUserInput: "hello" })).toEqual({
      injectSteps: [
        { systemMessage: { systemMessage: "<system-reminder>\nToday is Friday.\n</system-reminder>" } },
      ],
    });
    rmSync(join(place.project, "prompted"));
    expect(await place.answer({ ...prompt, invocationNum: 1, lastUserInput: "hello" })).toEqual({});
    const subagent = {
      ...prompt,
      rootConversationId: "chat",
      conversationId: "helper",
      lastUserInput: "hello",
    };
    expect(await place.answer(subagent)).toEqual({});
    expect(existsSync(join(place.project, "prompted"))).toBe(false);

    expect(await place.answer({ hookEventName: "SessionStart" })).toEqual({
      injectSteps: [
        { systemMessage: { systemMessage: "<system-reminder>\nRemember the milk.\n</system-reminder>" } },
      ],
    });
  });
});

test("a hook still running at its timeout is stopped, and decides nothing", async () => {
  await inPlace({ user: [["PreToolUse", "sleep 30; exit 2", "Bash", 1]] }, async (place) => {
    const started = performance.now();
    expect(await place.answer(shell("ls"))).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(SLOW_HOOK_MS);
  });
});
