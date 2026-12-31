import { expect, test } from "bun:test";
import { recordField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { TerminalCatalog } from "../../adapters/host-files/agy-terminal-catalog.adapter.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { session, uuid } from "../../translators/_desktop-samples.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { panel, paste, scene } from "./_ownership-scene.adapter.ts";
import { receiveHook } from "./agy-terminal-hook.adapter.ts";

const { join, mkdirSync, writeFileSync }: typeof fixture = fixture;

const OTHER_ID = 8;
const PARTIAL_COUNT = 5;

test("initialization carries only observed permission settings and never asserts session idleness", async () => {
  for (const permission of [undefined, "plan"]) {
    const s = scene();
    try {
      Object.assign(s.wall.options.launch, { permissionMode: permission });
      s.wall.opening = "open";
      s.wall.catalog = new TerminalCatalog(s.dir, [], s.dir);
      s.show(panel);
      const reply = required(recordField(s.frames.at(-1), "response"));
      const fields = required(recordField(reply, "response"));
      expect(reply.request_id).toBe("open");
      expect(fields.current_permission_mode).toBeUndefined();
      for (const key of [
        "session_state",
        "pending_permission_requests",
        "pending_user_dialog_requests",
        "pending_elicitation_requests",
      ]) {
        expect(Object.hasOwn(fields, key)).toBe(false);
      }
    } finally {
      await s.close();
    }
  }
});

function completed(wall: ReturnType<typeof scene>["wall"], root: string): void {
  receiveHook(wall, {
    payload: {
      hookEventName: "Stop",
      conversationId: root,
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
    },
    gone: new Promise<void>(() => undefined),
    answer: () => undefined,
  });
}
function permissionPlanner(args: JsonRecord): JsonRecord {
  return {
    type: "PLANNER_RESPONSE",
    source: "MODEL",
    status: "DONE",
    [wireNames.stepIndex]: 2,
    [wireNames.toolCalls]: [{ name: "run_command", args }],
  };
}
function originalInput(): JsonRecord {
  return {
    type: "USER_INPUT",
    source: "USER_EXPLICIT",
    status: "DONE",
    [wireNames.stepIndex]: 1,
    content: ["<USER_REQUEST>", "original", "</USER_REQUEST>"].join("\n"),
  };
}
test("a stale approval panel cannot authorize an editor write or conceal the owner's final planner", async () => {
  const s = scene();
  try {
    const root = "owned";
    const dir = join(s.dir, "brain", root, ".system_generated", "logs");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "transcript_full.jsonl");
    const args = { [wireNames.commandLine]: "demo", [wireNames.cwd]: "untouched" };
    const requested = permissionPlanner(args);
    const record = (...lines: JsonRecord[]): void =>
      writeFileSync(path, lines.map((v) => `${JSON.stringify(v)}\n`).join(""));
    const id = uuid(OTHER_ID);
    expect(await s.bound.read(encodeDesktop({ type: "user", id, session, content: "original" }))).toBe(
      "transferring",
    );
    const input = originalInput();
    record(input, requested);
    Object.assign(s.adapter, { listener: { close: (): void => undefined } });
    Object.assign(s.adapter.queries, { identity: { conversation: root, model: undefined } });
    const prompt = "Requesting permission for:\ndemo\n\n> 1. Yes, run command\n  2. No";
    s.show(prompt);
    const card = required(s.frames.at(-1));
    expect(card.request).toMatchObject({ [wireNames.toolName]: "run_command", input: args });
    s.show(`${prompt}\n${panel}`);
    expect(
      s.reply(required(stringField(card, "request_id")), { behavior: "allow", updatedInput: args }),
    ).toBe("expired");
    expect(s.writes).toEqual([`${paste("original")}\r`]);
    record(input, requested, {
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      [wireNames.stepIndex]: 3,
      content: "finished",
      model: "reported",
    });
    completed(s.wall, root);
    s.show(prompt);
    s.show(prompt);
    expect(s.frames.filter((e) => e.type === "control_request")).toHaveLength(1);
    expect(s.frames.filter((e) => e.type === "control_cancel_request")).toMatchObject([
      { [wireNames.requestId]: card.request_id },
    ]);
    expect(s.frames.filter((e) => e.type === "assistant")).toMatchObject([
      { message: { model: "reported" } },
    ]);
    expect(s.frames.filter((e) => e.type === "result")).toMatchObject([
      { result: "finished", [wireNames.userMessageUuid]: id },
    ]);
    expect(
      s.reply(required(stringField(card, "request_id")), { behavior: "allow", updatedInput: args }),
    ).toBe("expired");
    expect(s.writes).toEqual([`${paste("original")}\r`]);
  } finally {
    await s.close();
  }
});

test("one allowed native call, settings effects separate, no changed or stale approval", async () => {
  const s = scene();
  try {
    const input = { [wireNames.path]: "fixture" };
    for (const updatedPermissions of [
      [],
      [{ type: "addRules", rules: [{ toolName: "sensitive-fixture" }] }],
    ]) {
      const a = s.ask("read_file", "one", input);
      const allow = { behavior: "allow", updatedInput: input, updatedPermissions };
      expect(s.reply(a.id, { ...allow, [wireNames.toolUseId]: "another" })).toBe("expired");
      expect(a.answers).toHaveLength(0);
      expect(s.reply(a.id, { ...allow, [wireNames.toolUseId]: "one" })).toBe("answered");
      expect(a.answers).toEqual([{ decision: "auto_approve" }]);
      expect(s.reply(a.id, allow)).toBe("expired");
      expect(
        s.frames.filter((e) => e.request_id === a.id && e.seatd_reason === "updatedPermissions"),
      ).toHaveLength(updatedPermissions.length);
    }
    const plain = s.ask("read_file", "two", input);
    await s.reply(plain.id, { behavior: "allow", updatedPermissions: [] });
    expect(plain.answers).toEqual([{ decision: "allow" }]);
    const edit = s.ask("read_file", "three", input);
    await s.reply(edit.id, { behavior: "allow", updatedInput: { [wireNames.path]: "elsewhere" } });
    expect(edit.answers).toMatchObject([
      { decision: "deny", reason: expect.stringContaining("updatedInput") },
    ]);
    const denied = s.ask("read_file", "four", input);
    await s.reply(denied.id, { behavior: "deny" });
    expect(denied.answers).toEqual([{ decision: "deny", reason: "Desktop denied this call." }]);
    const expired = s.ask("read_file", "gone", input);
    expired.gone.resolve();
    await expired.gone.promise;
    expect(s.reply(expired.id, { behavior: "allow" })).toBe("expired");
    expect(expired.answers).toEqual([]);
    expect(s.frames.some((e) => e.type === "control_response")).toBe(false);
    const records = JSON.stringify(s.db.query("select data from exchange").all());
    expect(records).toContain("permissionEdits");
    expect(records).not.toContain("sensitive-fixture");
    expect(s.writes).toEqual([]);
  } finally {
    await s.close();
  }
});

test("a busy owner with a free editor accepts an addressed peer without a local turn", async () => {
  const s = scene();
  try {
    s.show(panel.replace("? for shortcuts", "esc to cancel"));
    const id = uuid(OTHER_ID);
    const handoff = s.bound.read(
      encodeDesktop({
        type: "user",
        id,
        session,
        origin: { kind: "peer", from: `local_${session}` },
        content: "hello",
      }),
    );
    expect(handoff).toBe("transferring");
    expect(s.writes).toEqual([`${paste("hello")}\r`]);
    expect(s.frames.some((e) => e.state === "started" || e.type === "result")).toBe(false);
  } finally {
    await s.close();
  }
});

test("host review is not permission and a valid delayed prompt answer hands off once", async () => {
  const s = scene();
  try {
    const { routes } = s.wall;
    routes.configure({
      prompts: ["first", "second"],
      instructions: "",
      reviews: [{ matcher: "read_file", callback: "before" }],
      omitted: [],
    });
    const tool = s.ask("read_file", "a", { [wireNames.path]: "demo" });
    expect(s.reply(tool.id, { behavior: "allow" })).toBe("expired");
    await s.reply(tool.id, {
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" },
    });
    expect(tool.answers).toHaveLength(0);
    const card = required(s.frames.at(-1));
    expect(card.request).toMatchObject({ subtype: "can_use_tool", [wireNames.nativeToolUseId]: "a" });
    await s.reply(required(stringField(card, "request_id")), { behavior: "deny" });
    expect(tool.answers[0]?.decision).toBe("deny");
    const op = s.bound.read(
      encodeDesktop({ type: "user", id: uuid(PARTIAL_COUNT), session, content: "hello" }),
    );
    await op;
    const a = String(s.frames.at(-1)?.request_id);
    expect(s.reply(a, {})).toBe("answered");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const b = String(s.frames.at(-1)?.request_id);
    expect(a).not.toBe(b);
    const audit = s.db
      .query("select json_extract(data,'$.callback') from exchange where operation='promptReview'")
      .values();
    expect(new Set(audit.flat()).size).toBe(2);
    expect(JSON.stringify(audit)).not.toContain("first");
    expect(s.reply(a, {})).toBe("expired");
    expect(s.writes).toEqual([]);
    await s.reply(b, {});
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(s.writes).toEqual([`${paste("hello")}\r`]);
  } finally {
    await s.close();
  }
});

for (const mutation of ["step", "arguments", "owner", "ambiguous", "partial", "id"] as const) {
  test(`a prompt reply must still address the same native command, ${mutation}`, async () => {
    const s = scene();
    const args = { [wireNames.commandLine]: "demo", [wireNames.cwd]: "first" };
    const prompt = "Requesting permission for:\ndemo\n\n> 1. Yes, run command\n  2. No";
    function planner(owner: string, row: JsonRecord): void {
      const folder = join(s.dir, "brain", owner, ".system_generated", "logs");
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "transcript_full.jsonl"), `${JSON.stringify(row)}\n`);
      Object.assign(s.wall.queries, { identity: { conversation: owner, model: undefined } });
    }
    try {
      planner("root", permissionPlanner(args));
      s.show(prompt);
      s.show(prompt);
      const first = String(s.frames.at(-1)?.request_id);
      expect(s.frames.filter((x) => x.type === "control_request")).toHaveLength(1);
      const change = permissionPlanner(args);
      if (mutation === "arguments") {
        planner("root", permissionPlanner({ ...args, [wireNames.cwd]: "different" }));
      } else if (mutation === "partial") {
        s.show("");
      } else if (mutation === "id") {
        planner("root", {
          ...change,
          [wireNames.toolCalls]: [{ id: "different", name: "run_command", args }],
        });
      } else if (mutation === "step") {
        planner("root", { ...change, [wireNames.stepIndex]: 3 });
      } else if (mutation === "owner") {
        planner("other", change);
      } else {
        const call = { name: "run_command", args };
        planner("root", { ...change, [wireNames.toolCalls]: [call, call] });
      }
      expect(s.reply(first, { behavior: "allow", updatedInput: args })).toBe("expired");
      expect(s.writes).toEqual([]);
      s.show(prompt);
      s.show(prompt);
      const cards = s.frames.filter((x) => x.type === "control_request");
      const expected = { step: 2, arguments: 2, owner: 2, ambiguous: 1, partial: 2, id: 2 };
      expect(cards).toHaveLength(expected[mutation]);
      if (mutation === "ambiguous") {
        planner("root", permissionPlanner(args));
        s.show(prompt);
      }
      const second = String(s.frames.at(-1)?.request_id);
      expect(second).not.toBe(first);
      expect(s.reply(first, { behavior: "allow" })).toBe("expired");
      expect(s.reply(second, { behavior: "deny" })).toBe("answered");
      s.show(prompt);
      expect(s.writes).toEqual(["\x1b"]);
      expect(s.frames.filter((x) => x.type === "control_request")).toHaveLength(2);
    } finally {
      await s.close();
    }
  });
}
