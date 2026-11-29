import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { DiscoveredSkills, JsonRecord } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";
import { isTypedTurn } from "./acp-typed-turn.policy.ts";

/*
 * Only a turn the user typed runs a `/name` Claude skill as its body. The same text queued by a peer reaches `agy`
 * exactly as sent, so a peer cannot invoke the user's skills by writing their names.
 */

const SKILL_TEXT = "/deep-think the budget";

async function promptsFor(lines: readonly JsonRecord[]): Promise<readonly string[]> {
  const agy = createFakeAgy((method, _params, self) => {
    if (method === "session/new") {
      // agy has announced its roster (an empty one), so a typed local skill may expand.
      self.emit(updateEnvelope({ sessionUpdate: "available_commands_update", availableCommands: [] }));
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: { stopReason: "end_turn" } };
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const discoverSkills = (): Promise<DiscoveredSkills> =>
    Promise.resolve({
      commands: [
        { name: "deep-think", description: "Think", hint: "", body: "Think hard about: $ARGUMENTS" },
      ],
      skillNames: ["deep-think"],
    });
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, discoverSkills }, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  for (const line of lines) {
    stdin.push(line);
  }
  const prompts = (): readonly JsonRecord[] =>
    agy.calls.filter((call) => call.method === "session/prompt").map((call) => call.params);
  await waitUntil(() => prompts().length === lines.length);
  stdin.end();
  await running;
  return prompts().map((params) => JSON.stringify(params.prompt));
}

test("a skill the user typed expands to its body, and the same text from a peer reaches agy unexpanded", async () => {
  const [typed, human, peer] = await promptsFor([
    { type: "user", uuid: "u-1", message: { role: "user", content: SKILL_TEXT } },
    { type: "user", uuid: "u-2", origin: { kind: "human" }, message: { role: "user", content: SKILL_TEXT } },
    { type: "user", uuid: "u-3", origin: { kind: "peer" }, message: { role: "user", content: SKILL_TEXT } },
  ]);

  expect(typed).toContain("Think hard about: the budget");
  expect(human).toContain("Think hard about: the budget");
  expect(peer).toContain(JSON.stringify({ type: "text", text: SKILL_TEXT }));
  expect(peer).not.toContain("Think hard about");
});

test("a turn is typed when its origin is absent or human, and not for a peer or another kind", () => {
  expect(isTypedTurn({})).toBe(true);
  expect(isTypedTurn({ origin: { kind: "human" } })).toBe(true);
  expect(isTypedTurn({ origin: { kind: "peer" } })).toBe(false);
  expect(isTypedTurn({ origin: { kind: "wakeup" } })).toBe(false);
});
