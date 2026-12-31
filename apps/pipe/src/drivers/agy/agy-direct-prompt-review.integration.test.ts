import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { session, uuid } from "../../translators/_desktop-samples.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { type OwnershipScene, paste, scene } from "./_ownership-scene.adapter.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";

async function respond(s: OwnershipScene, request: string, reason: string): Promise<void> {
  if (reason === "review_cancelled") {
    await s.bound.read(encodeDesktop({ type: "control_cancel_request", id: request }));
  } else if (reason === "review_timeout" || reason === "review_error") {
    let selectedFailure: "timeout" | "failed";
    if (reason === "review_timeout") {
      selectedFailure = "timeout";
    } else {
      selectedFailure = "failed";
    }
    await s.reply(request, {}, selectedFailure);
  } else {
    let selectedReview: JsonRecord;
    if (reason === "review_blocked") {
      selectedReview = { decision: "block" };
    } else if (reason === "review_async") {
      selectedReview = { async: true };
    } else {
      selectedReview = { hookSpecificOutput: { hookEventName: "PreToolUse" } };
    }
    await s.reply(request, selectedReview);
  }
}
test("prompt review belongs to Desktop and has a distinct outcome for every failure source", async () => {
  const s = scene();
  try {
    const { routes } = s.wall;
    routes.configure({ prompts: ["review"], instructions: "", reviews: [], omitted: [] });
    for (const [i, reason] of [
      "review_blocked",
      "review_cancelled",
      "review_timeout",
      "review_error",
      "review_async",
      "review_invalid",
    ].entries()) {
      const id = uuid(i + 10);
      const result = s.bound.read(encodeDesktop({ type: "user", id, session, content: "hello" }));
      expect(await result).toBe("transferring");
      const request = String(s.frames.at(-1)?.request_id);
      expect(s.reply("wrong", {})).toBe("expired");
      expect(s.writes).toEqual([]);
      // Wait on the end of this handoff, not a wall-clock delay.
      const done = s.adapter.writable({ kind: "submit", id: "after", parts: ["unused"] });
      expect(done).toBeDefined();
      await respond(s, request, reason);
      await done;
      expect(s.frames.at(-1)).toMatchObject({
        type: "result",
        [wireNames.userMessageUuid]: id,
        [wireNames.isError]: true,
        result: expect.stringContaining(reason),
      });
      expect(s.reply(request, {})).toBe("expired");
    }
    expect(s.writes).toEqual([]);
    routes.cwd = undefined;
    expect(await routes.reviewPrompt("no address")).toBe("review_missing");
    routes.cwd = "synthetic";
    const interrupted = routes.reviewPrompt("disconnected");
    await Promise.resolve();
    routes.close();
    expect(await interrupted).toBe("review_disconnected");
    expect(
      s.db
        .query(
          "select distinct json_extract(data,'$.source') from exchange where operation='unavailable' and json_extract(data,'$.reason')='review_blocked'",
        )
        .values(),
    ).toEqual([["originating_endpoint"]]);
  } finally {
    await s.close();
  }
});

test("a prompt callback cannot smuggle context to another invocation or accept a different RPC", async () => {
  const s = scene();
  try {
    const { routes } = s.wall;
    routes.configure({ prompts: ["first", "second"], instructions: "", reviews: [], omitted: [] });
    const review = routes.reviewPrompt("first review");
    await Promise.resolve();
    const id = String(s.frames.at(-1)?.request_id);
    expect(
      s.reply(id, {
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext: "not a launch instruction",
        },
      }),
    ).toBe("answered");
    expect(s.frames.at(-1)).toMatchObject({
      subtype: "notification",
      [wireNames.requestId]: id,
      [wireNames.seatdReason]: "additionalContext",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const second = String(s.frames.at(-1)?.request_id);
    expect(s.reply(second, { [wireNames.mcpResponse]: { jsonrpc: "2.0", id: 1, result: {} } })).toBe(
      "answered",
    );
    expect(await review).toBe("review_invalid");
    const outputs: JsonRecord[] = [];
    const run = hookRunOf({
      payload: { conversationId: "root", hookEventName: "PreInvocation" },
      gone: new Promise<void>(() => undefined),
      answer: (x: JsonRecord): void => {
        outputs.push(x);
      },
    });
    if (!run) {
      throw new Error("no hook");
    }
    routes.take(run);
    routes.close();
    expect(outputs).toEqual([{}]);
    expect(s.writes).toEqual([]);
  } finally {
    await s.close();
  }
});
test("a second submission waiting on a writer that never drains closes before the journal", async () => {
  const s = scene();
  const first = uuid(1);
  const second = uuid(2);
  const send = (id: string): ReturnType<typeof s.bound.read> =>
    s.bound.read(encodeDesktop({ type: "user", id, session, content: "unpublished" }));
  try {
    expect(await send(first)).toBe("transferring");
    const waiting = send(second);
    expect(waiting).toBeInstanceOf(Promise);
    const rows = s.db
      .query("select phase,correlation from exchange where operation='submit' order by seq")
      .values();
    expect(rows.map(([phase]) => phase)).toEqual(["attempt", "transferring", "attempt"]);
    const alias = required(rows.at(-1)?.[1]);
    expect(alias).not.toBe(second);
    expect(alias).not.toBe(rows.at(0)?.[1]);
    s.wall.finish();
    await s.bound.close();
    expect(await waiting).toBe("unavailable");
    await Promise.resolve();
    expect(s.writes).toEqual([`${paste("unpublished")}\r`]);
    expect(
      s.db.query("select correlation from exchange where operation='submit' and phase='failure'").values(),
    ).toEqual([[alias]]);
    expect(
      s.db
        .query("select correlation from exchange where json_extract(data,'$.reason')='handoff_closed'")
        .values(),
    ).toEqual([[alias]]);
  } finally {
    await s.close();
  }
});
