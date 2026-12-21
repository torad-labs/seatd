import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  ROSTER_SESSION_ID,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Desktop's permission rules and folder grants at work on `agy`'s permission requests (#135): a call they allow is
 * answered yes with no card, one they deny is answered no with no card, one they ask for, or say nothing of, is asked of
 * Desktop as before, and each write replaces the one before. The file system is the edge here: `realPlaceOf` is a table
 * of the one link the scene lays out (`real-path.adapter.integration.test.ts` holds the real one).
 */

const MODEL = "--model=claude-antigravity--gem-4-neon";
const CWD = "/workspace/project";
const LINK = "/workspace/project/escape";
const LINK_TARGET = "/etc";

interface Answer {
  readonly id: JsonValue;
  readonly result: JsonRecord;
}

interface World {
  readonly answers: Answer[];
  readonly emitted: JsonRecord[];
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
}

const OPTIONS = [
  { optionId: "allow", kind: "allow_once", name: "Allow" },
  { optionId: "reject", kind: "reject_once", name: "Reject" },
];

function commandCall(command: string): JsonRecord {
  return { kind: "execute", title: command, rawInput: { command } };
}

function readCall(path: string): JsonRecord {
  return { kind: "read", title: "Read a file", locations: [{ path }], rawInput: { path } };
}

function startCall(cwd: string): JsonRecord {
  return {
    name: "call_mcp_tool",
    rawInput: wireObject([
      ["ServerName", "ccd_session"],
      ["ToolName", "start_session"],
      ["Arguments", { cwd }],
    ]),
  };
}

function realPlaceOf(path: string): string | undefined {
  if (path === LINK || path.startsWith(`${LINK}/`)) {
    return `${LINK_TARGET}${path.slice(LINK.length)}`;
  }
  return path;
}

function askedOfDesktop(emitted: readonly JsonRecord[]): readonly JsonRecord[] {
  return emitted
    .map((line) => recordField(line, "request"))
    .filter((request): request is JsonRecord => stringField(request, "subtype") === "can_use_tool");
}

/** A session whose `agy` asks leave for `calls[n]` in turn `n + 1`, its answers recorded. */
function startSession(mode: string, calls: readonly JsonRecord[]): World {
  const answers: Answer[] = [];
  const emitted: JsonRecord[] = [];
  let prompts = 0;
  const fake = createFakeAgy(async (method, _params, self) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      prompts += 1;
      const asked = prompts;
      const asksBefore = askedOfDesktop(emitted).length;
      self.emit({
        jsonrpc: "2.0",
        id: asked,
        method: "session/request_permission",
        params: {
          sessionId: ROSTER_SESSION_ID,
          toolCall: { toolCallId: `call-${asked}`, ...calls[asked - 1] },
          options: OPTIONS,
        },
      });
      await waitUntil(() => answers.length >= asked || askedOfDesktop(emitted).length > asksBefore);
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  const agy: FakeAgy = {
    ...fake,
    connection: {
      ...fake.connection,
      respond: (id: JsonValue, result: JsonRecord): boolean => {
        answers.push({ id, result });
        return true;
      },
    },
  };
  const harness = createSessionHarness({ argv: [MODEL, `--permission-mode=${mode}`], agy });
  const stdin = createLineStream();
  const running = runAcpSession(
    {
      ...harness.deps,
      cwd: CWD,
      home: "/home/zq",
      realPlaceOf,
      writeLine: (line: JsonRecord): void => {
        emitted.push(line);
      },
    },
    stdin.iterable,
  );
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  return { answers, emitted, stdin, running };
}

async function write(world: World, id: string, permissions: JsonRecord): Promise<void> {
  world.stdin.push(controlLine(id, { subtype: "apply_flag_settings", settings: { permissions } }));
  await waitUntil(() => findControlReply(world.emitted, id) !== undefined, "the write's answer");
  const subtype = recordField(findControlReply(world.emitted, id), "response")?.subtype;
  if (subtype !== "success") {
    throw new Error(`the write ${id} was answered ${String(subtype)}`);
  }
}

/** Sends turn `n`, and waits until `agy`'s request in it is answered or asked of Desktop. */
async function turn(world: World, n: number): Promise<void> {
  const asksBefore = askedOfDesktop(world.emitted).length;
  world.stdin.push({ type: "user", uuid: `u-${n}`, message: { role: "user", content: `Turn ${n}` } });
  await waitUntil(
    () =>
      world.answers.some((answer) => answer.id === n) || askedOfDesktop(world.emitted).length > asksBefore,
    `turn ${n}'s request decided`,
  );
}

function selected(optionId: string): JsonRecord {
  return { outcome: { outcome: "selected", optionId } };
}

async function end(world: World): Promise<void> {
  world.stdin.end();
  await world.running;
}

test("an allowed command runs with no card, and the same command chained to another is asked", async () => {
  const world = startSession("default", [
    commandCall("git status --short"),
    commandCall("git status; rm -rf ~"),
  ]);
  try {
    await write(world, "w-1", { allow: ["Bash(git status:*)"] });
    await turn(world, 1);
    await turn(world, 2);
    expect(world.answers).toEqual([{ id: 1, result: selected("allow") }]);
    expect(askedOfDesktop(world.emitted).map((ask) => ask.tool_use_id)).toEqual(["call-2"]);
  } finally {
    await end(world);
  }
});

test("a denied command is refused with no card, even where the mode allows everything", async () => {
  const world = startSession("bypassPermissions", [commandCall("ls && rm -rf build"), commandCall("ls")]);
  try {
    await write(world, "w-1", { deny: ["Bash(rm:*)"] });
    await turn(world, 1);
    await turn(world, 2);
    expect(world.answers).toEqual([
      { id: 1, result: selected("reject") },
      { id: 2, result: selected("allow") },
    ]);
    expect(askedOfDesktop(world.emitted)).toEqual([]);
  } finally {
    await end(world);
  }
});

test("an ask rule is asked of Desktop as a rule's ask, even where the mode allows everything", async () => {
  const world = startSession("bypassPermissions", [commandCall("ls")]);
  try {
    await write(world, "w-1", { allow: ["Bash"], ask: ["Bash"] });
    await turn(world, 1);
    expect(world.answers).toEqual([]);
    const [ask] = askedOfDesktop(world.emitted);
    expect(ask).toMatchObject(
      wireObject([
        ["decision_reason_type", "rule"],
        ["matched_ask_rule", { source: "flagSettings" }],
      ]),
    );
  } finally {
    await end(world);
  }
});

test("a read in a granted folder runs with no card; one in a lookalike folder or through a link out is asked", async () => {
  const calls = [
    readCall("/data/granted/notes.md"),
    readCall("/data/granted-not/notes.md"),
    readCall(`${LINK}/passwd`),
    readCall(`${CWD}/src/a.ts`),
  ];
  const world = startSession("default", calls);
  try {
    await write(world, "w-1", { additionalDirectories: ["/data/granted"] });
    for (const [index] of calls.entries()) {
      await turn(world, index + 1);
    }
    // A card still open when its turn ends is cancelled to agy; only what was decided without one counts here.
    const decided = world.answers.filter(
      (answer) => recordField(answer.result, "outcome")?.outcome !== "cancelled",
    );
    expect(decided).toEqual([
      { id: 1, result: selected("allow") },
      { id: 4, result: selected("allow") },
    ]);
    expect(askedOfDesktop(world.emitted).map((ask) => ask.tool_use_id)).toEqual(["call-2", "call-3"]);
  } finally {
    await end(world);
  }
});

test("a later write replaces the one before: an allow it leaves out is withdrawn at once", async () => {
  const world = startSession("default", [commandCall("npm test"), commandCall("npm test")]);
  try {
    await write(world, "w-1", { allow: ["Bash(npm test)"] });
    await turn(world, 1);
    await write(world, "w-2", { deny: ["WebFetch"] });
    await turn(world, 2);
    expect(world.answers).toEqual([{ id: 1, result: selected("allow") }]);
    expect(askedOfDesktop(world.emitted).map((ask) => ask.tool_use_id)).toEqual(["call-2"]);
  } finally {
    await end(world);
  }
});

test("no rule grants a launch place: an allow of the launch tool still asks Desktop", async () => {
  const world = startSession("bypassPermissions", [startCall("/other")]);
  try {
    await write(world, "w-1", { allow: [START_SESSION, "mcp__ccd_session"] });
    await turn(world, 1);
    expect(world.answers).toEqual([]);
    expect(askedOfDesktop(world.emitted).map((ask) => ask.tool_name)).toEqual([START_SESSION]);
  } finally {
    await end(world);
  }
});

test("a write refused whole leaves the rules before it in force", async () => {
  const world = startSession("default", [commandCall("npm test")]);
  try {
    await write(world, "w-1", { allow: ["Bash(npm test)"] });
    world.stdin.push(
      controlLine("w-2", {
        subtype: "apply_flag_settings",
        settings: { permissions: { allow: ["Read(./x)"] } },
      }),
    );
    await waitUntil(() => findControlReply(world.emitted, "w-2") !== undefined, "the refused write's answer");
    expect(recordField(findControlReply(world.emitted, "w-2"), "response")?.subtype).toBe("error");
    await turn(world, 1);
    expect(world.answers).toEqual([{ id: 1, result: selected("allow") }]);
  } finally {
    await end(world);
  }
});
