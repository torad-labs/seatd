import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { answer, answering, asksFor, cards, command, line, runs } from "./_agy-question-scene.adapter.ts";
import { agentAsks, agentPage } from "./_agy-question-screens.policy.ts";
import { type OwnershipScene, panel, paste } from "./_ownership-scene.adapter.ts";

const { join, mkdirSync, writeFileSync }: typeof fixture = fixture;
const ROOT = "owned";
const CHILD = "child";
const ENTER = "\r";

/** An agent of this chat's that wants to run one command. */
function withAgent(line_: string): OwnershipScene {
  const { s } = answering([]);
  const folder = join(s.dir, "brain", CHILD, ".system_generated", "logs");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "transcript_full.jsonl"), asksFor(0, runs(line_)));
  s.wall.routes.tasks.children.set(CHILD, { root: ROOT, task: CHILD, call: "spawn", category: "agent" });
  return s;
}
test("an agent's question is asked in its name, holds nothing back, and a yes is AGY's key for it", async () => {
  const s = withAgent("touch c");
  try {
    s.show(agentAsks("Runner", "touch c"));
    expect(cards(s)).toMatchObject([
      {
        request: {
          [wireNames.agentId]: CHILD,
          input: command("touch c"),
          [wireNames.toolName]: "run_command",
        },
      },
    ]);
    // Nobody has answered it, and the chat's editor is free: a message goes through.
    expect(s.bound.read(encodeDesktop(user(crypto.randomUUID(), "hello")))).toBe("transferring");
    expect(s.writes).toEqual([`${paste("hello")}${ENTER}`]);
    s.show(agentAsks("Runner", "touch c"));
    expect(await answer(s, { behavior: "allow" })).toBe("answered");
    expect(s.writes.at(-1)).toBe("\x0b");
    expect(cards(s)).toHaveLength(1);
  } finally {
    await s.close();
  }
});

test("a no to an agent's question that comes while AGY draws is given once the question is drawn again", async () => {
  const s = withAgent("touch c");
  try {
    s.show(agentAsks("Runner", "touch c"));
    s.show("owner");
    const no = answer(s, { behavior: "deny", message: "no" });
    // The chat's editor is not the question's: a message waits for neither the answer nor its question.
    const sent = s.bound.read(encodeDesktop(user(crypto.randomUUID(), "hello")));
    s.show(panel.replace("owner", "drawing"));
    expect(await sent).toBe("transferring");
    expect(await no).toBe("expired");
    expect(s.writes).toEqual([`${paste("hello")}${ENTER}`]);
    s.show(agentAsks("Runner", "touch c"));
    s.show("owner");
    const again = answer(s, { behavior: "deny", message: "no" });
    s.show(agentAsks("Runner", "touch c"));
    expect(await again).toBe("answered");
    expect(s.writes.slice(1)).toEqual(["\x1bj"]);
  } finally {
    await s.close();
  }
});

test.each([
  ["the same question, is refused there, and closed once the question is off it", "touch c", ["2", "\x1b"]],
  ["another question, is only closed", "touch d", ["\x1b", "\x1b"]],
])("an agent's question refused opens that agent's page, which, when it shows %s", async (_, shown, keys) => {
  const s = withAgent("touch c");
  try {
    s.show(agentAsks("Runner", "touch c", "RunCommand"));
    expect(await answer(s, { behavior: "deny", message: "no" })).toBe("answered");
    s.show(agentAsks("Runner", "touch c"));
    // AGY draws the box once more, and then its page, at first with no question on it.
    s.show(agentAsks("Runner", "touch c"));
    s.show(agentPage("Runner"));
    expect(s.writes).toEqual(["\x1bj"]);
    s.show(agentPage("Runner", shown));
    s.show(agentPage("Runner", shown));
    expect(s.writes).toEqual(["\x1bj", ...keys.slice(0, 1)]);
    s.show(agentPage("Runner"));
    s.show(panel);
    expect(s.writes).toEqual(["\x1bj", ...keys]);
    expect(cards(s)).toHaveLength(1);
  } finally {
    await s.close();
  }
});

test.each(["ERROR", "CANCELED"])(
  "an agent AGY ends at the person's no, which it records as %s, is told to Desktop as stopped, once",
  async (status) => {
    const s = withAgent("touch c");
    const file = join(s.dir, "brain", CHILD, ".system_generated", "logs", "transcript_full.jsonl");
    const ended = (): JsonRecord[] => s.frames.filter((f) => f.subtype === "task_notification");
    try {
      s.wall.childWire.cursors.set(CHILD, { parent: "spawn", offset: 0, calls: new Map([[1, "call-c"]]) });
      s.show(agentAsks("Runner", "touch c"));
      await answer(s, { behavior: "deny", message: "no" });
      s.show(agentPage("Runner", "touch c"));
      s.show(panel);
      // The no was typed. AGY has not taken it until its record says so.
      expect(ended()).toEqual([]);
      const refused = { type: "GENERIC", source: "MODEL", status, content: "user denied permission" };
      writeFileSync(file, asksFor(0, runs("touch c")) + line({ ...refused, [wireNames.stepIndex]: 1 }));
      s.show(panel);
      s.show(panel);
      expect(ended()).toMatchObject([{ [wireNames.taskId]: CHILD, status: "stopped" }]);
      const told = s.frames.filter((f) => JSON.stringify(f).includes("user denied permission"));
      expect(told).toMatchObject([
        { message: { content: [{ [wireNames.nativeToolUseId]: "call-c", [wireNames.isError]: true }] } },
      ]);
    } finally {
      await s.close();
    }
  },
);
