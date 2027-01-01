import { expect, test } from "bun:test";
import { recordField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { session, uuid } from "../../translators/_desktop-samples.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { panel, paste, scene } from "./_ownership-scene.adapter.ts";

const OTHER_ID = 8;
const PARTIAL_COUNT = 5;

test("initialization carries only observed permission settings and never asserts session idleness", async () => {
  for (const permission of [undefined, "plan"]) {
    const s = scene();
    try {
      Object.assign(s.wall.options.launch, { permissionMode: permission });
      s.wall.opening = "open";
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

test("an AGY hook is answered at once with what Desktop's reviews of the call came to, and no person is asked", async () => {
  const s = scene();
  const input = { [wireNames.path]: "demo" };
  const say = (permissionDecision?: string, permissionDecisionReason?: string): JsonRecord => ({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      ...(permissionDecision !== undefined && { permissionDecision }),
      ...(permissionDecisionReason !== undefined && { permissionDecisionReason }),
    },
  });
  try {
    // With no review of it, AGY judges the call itself.
    expect(s.ask("read_file", "none", input).answers).toEqual([{ decision: "allow" }]);
    s.wall.routes.configure({
      prompts: [],
      instructions: "",
      reviews: ["one", "two"].map((callback) => ({ matcher: "read_file", callback })),
      omitted: [],
    });
    const cases: [JsonRecord, JsonRecord, JsonRecord][] = [
      [{}, {}, { decision: "allow" }],
      [say("allow"), {}, { decision: "auto_approve" }],
      [say("ask"), say("allow"), { decision: "force_ask" }],
      [say("allow"), say("ask"), { decision: "force_ask" }],
      [say("allow"), say("deny", "not in this folder"), { decision: "deny", reason: "not in this folder" }],
    ];
    for (const [index, [first, second, verdict]] of cases.entries()) {
      const asked = s.ask("read_file", `call-${index}`, input);
      expect(s.reply(asked.id, { behavior: "allow" })).toBe("expired");
      await s.reply(asked.id, first);
      expect(asked.answers).toEqual([]);
      const other = String(s.frames.at(-1)?.request_id);
      expect(other).not.toBe(asked.id);
      await s.reply(other, second);
      expect(asked.answers).toEqual([verdict]);
      // A late or repeated word changes nothing.
      expect(s.reply(other, say("allow"))).toBe("expired");
    }
    const gone = s.ask("read_file", "gone", input);
    gone.gone.resolve();
    await gone.gone.promise;
    expect(s.reply(gone.id, {})).toBe("expired");
    expect(gone.answers).toEqual([]);
    const asks = s.frames.filter((f) => recordField(f, "request")?.subtype === "can_use_tool");
    expect([asks, s.writes]).toEqual([[], []]);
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

test("a valid delayed prompt answer hands off once", async () => {
  const s = scene();
  try {
    const { routes } = s.wall;
    routes.configure({
      prompts: ["first", "second"],
      instructions: "",
      reviews: [],
      omitted: [],
    });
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
