import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import type { Command } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { setup, wireLaunch } from "./_desktop-scenes.adapter.ts";
import { decodeLine } from "./_desktop-stdio.adapter.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";

const { rmSync, temporary }: typeof fixture = fixture;

function approval(): { answers: unknown[]; input: JsonRecord; hooks: DirectHooks } {
  const answers: unknown[] = [];
  const hooks = new DirectHooks(
    () => undefined,
    () => "gate",
  );
  const input = {
    [wireNames.serverName]: "fixture",
    [wireNames.nativeToolName]: "list",
    [wireNames.arguments]: {},
  };
  const h = hookRunOf({
    payload: {
      conversationId: "root",
      hookEventName: "PreToolUse",
      toolCall: { id: "specific", name: "call_mcp_tool", args: input },
    },
    gone: new Promise<void>(() => undefined),
    answer: (r: JsonRecord) => {
      answers.push(r);
    },
  });
  if (!h) {
    throw new Error("no hook");
  }
  hooks.take(h);
  return { input, answers, hooks };
}
test("one scoped, unchanged Desktop allowance goes to one live hook only", () => {
  for (const match of [true, false]) {
    const { input, answers, hooks } = approval();

    const decode = (target: string): Command => {
      let selectedInput: typeof input;
      if (match) {
        selectedInput = input;
      } else {
        selectedInput = { ...input, [wireNames.serverName]: "elsewhere" };
      }
      return decodeLine(
        JSON.stringify({
          type: "control_response",
          response: {
            subtype: "success",
            [wireNames.requestId]: "gate",
            response: {
              behavior: "allow",
              [wireNames.toolUseId]: target,
              updatedInput: selectedInput,
            },
          },
        }),
      );
    };
    const wrong = decode("other");
    const right = decode("specific");
    if (wrong.kind !== "decision" || right.kind !== "decision") {
      throw new Error("missing decision");
    }
    expect(hooks.answer(wrong)).toBe("expired");
    expect(answers).toHaveLength(0);
    expect(hooks.answer(right)).toBe("answered");
    expect(hooks.answer(right)).toBe("expired");
    expect(answers).toHaveLength(1);
    let selectedDecision: "auto_approve" | "deny";
    if (match) {
      selectedDecision = "auto_approve";
    } else {
      selectedDecision = "deny";
    }
    expect(answers[0]).toMatchObject({ decision: selectedDecision });
    hooks.close();
  }
});
test("next always reaches the native input and waiting notices cannot authorize a future hook", async () => {
  const root = temporary("one-next-");
  const s = setup(root);
  try {
    wireLaunch(s);
    s.adapter.input = "active";
    s.adapter.address = { root: s.owner, step: 1 };
    const count = s.effects.length;
    expect(s.send("next", user(s.id(), "Maple", "next")).disposition).toBe("isolated");
    expect(s.effects[count]?.value).toMatchObject({ channel: "stdin" });
    expect(s.send("later", user(s.id(), "Willow", "later")).disposition).toBe("unsupported");
    for (const id of [s.id(), s.id()]) {
      s.send("waiting", {
        type: "control_request",
        id,
        name: "set_message_waiting",
        payload: { waiting: true },
      });
    }
    expect(s.send("tail", user(s.id(), "B", "next")).disposition).toBe("isolated");
    expect(s.send("head", user(s.id(), "A", "now")).disposition).toBe("unavailable");
    expect(s.effects).toHaveLength(count + 2);
    s.adapter.input = undefined;
  } finally {
    await s.client.close();
    rmSync(root, { recursive: true });
  }
});
