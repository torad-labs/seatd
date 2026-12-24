import { expect, test } from "bun:test";
import { turnResults } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord, JsonValue } from "./acp.types.ts";
import { arrayField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Desktop's permission mode as each message is given in it: `agy` is told to plan a message sent in plan mode, and of
 * no other mode, since the session decides its calls itself. A message keeps the mode Desktop had when it was sent.
 */

function userSays(uuid: string, content: JsonValue): JsonRecord {
  return { type: "user", uuid, message: { role: "user", content } };
}

/** An `agy` whose first turn ends once `firstEnds` settles; every later one ends at once. */
function agyWithFirstTurn(firstEnds: Promise<void>): FakeAgy {
  return createFakeAgy(async (method, _params, self): Promise<AgentAnswer> => {
    if (method === "prompt" && self.calls.filter((call) => call.method === "prompt").length === 1) {
      await firstEnds;
    }
    return { kind: "result", result: ROSTER_RESULT };
  });
}

/** Each message `agy` was given, and whether it was to plan it. */
function given(agy: FakeAgy): readonly { readonly isPlan: unknown; readonly said: unknown }[] {
  return agy.calls
    .filter((call) => call.method === "prompt")
    .map((call) => ({ isPlan: call.params.isPlan, said: arrayField(call.params, "prompt").at(-1) }));
}

test("a following Desktop turn is planned once Desktop says so, and a turn without a change stays so", async () => {
  const agy = agyWithFirstTurn(Promise.resolve());
  const harness = createSessionHarness({ argv: ["--permission-mode=acceptEdits"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init", { subtype: "initialize" }));
  stdin.push(userSays("first", "First"));
  await waitUntil(() => turnResults(harness.emitted).length === 1);
  stdin.push(controlLine("restrict", { subtype: "set_permission_mode", mode: "plan" }));
  const side = "<side-sessions-event>Child finished</side-sessions-event>";
  const ci = "<ci-monitor-event>Build failed</ci-monitor-event>";
  stdin.push(userSays("second", side));
  await waitUntil(() => turnResults(harness.emitted).length === 2);
  stdin.push(userSays("third", [{ type: "text", text: ci }]));
  stdin.end();
  await running;
  expect(findControlReply(harness.emitted, "restrict")).toMatchObject({ response: { subtype: "success" } });
  expect(given(agy)).toEqual([
    { isPlan: false, said: { type: "text", text: "First" } },
    { isPlan: true, said: { type: "text", text: side } },
    { isPlan: true, said: { type: "text", text: ci } },
  ]);
  expect(turnResults(harness.emitted).map((line) => line.user_message_uuid)).toEqual([
    "first",
    "second",
    "third",
  ]);
});

test("a session launched in plan mode plans its first message", async () => {
  const agy = agyWithFirstTurn(Promise.resolve());
  const harness = createSessionHarness({ argv: ["--permission-mode=plan"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init", { subtype: "initialize" }));
  stdin.push(userSays("first", "First"));
  stdin.end();
  await running;
  expect(given(agy)).toEqual([{ isPlan: true, said: { type: "text", text: "First" } }]);
});

test("an effort level agy does not offer is answered to Desktop as refused, not as applied", async () => {
  const agy = agyWithFirstTurn(Promise.resolve());
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push(controlLine("effort-1", { subtype: "apply_flag_settings", settings: { effortLevel: "max" } }));
  stdin.end();
  await running;
  expect(findControlReply(harness.emitted, "effort-1")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining('has no "max" effort') },
  });
});

test("a mode sent between two waiting messages holds for the second and never for the first", async () => {
  const firstEnds = Promise.withResolvers<void>();
  const agy = agyWithFirstTurn(firstEnds.promise);
  const harness = createSessionHarness({ argv: ["--permission-mode=bypassPermissions"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init") !== undefined);
  const set = (mode: string): void => stdin.push(controlLine(mode, { subtype: "set_permission_mode", mode }));
  set("plan");
  stdin.push(userSays("first", "first"));
  await waitUntil(() => given(agy).length === 1, "the first message given");
  stdin.push({ ...userSays("second", "second"), priority: "later" });
  set("default");
  stdin.push(userSays("third", "third"));
  stdin.push(controlLine("again", { subtype: "set_permission_mode", mode: "plan" }));
  stdin.push(userSays("last", "last"));
  stdin.push(controlLine("ping", { subtype: "get_binary_version" }));
  await waitUntil(() => findControlReply(harness.emitted, "ping") !== undefined);
  firstEnds.resolve();
  stdin.end();
  await running;
  expect(given(agy)).toEqual([
    { isPlan: true, said: { type: "text", text: "first" } },
    { isPlan: true, said: { type: "text", text: "second" } },
    { isPlan: false, said: { type: "text", text: "third" } },
    { isPlan: true, said: { type: "text", text: "last" } },
  ]);
  const results = turnResults(harness.emitted).map((line) => [line.user_message_uuid, line.is_error]);
  expect(results).toEqual([
    ["first", false],
    ["second", false],
    ["third", false],
    ["last", false],
  ]);
});
