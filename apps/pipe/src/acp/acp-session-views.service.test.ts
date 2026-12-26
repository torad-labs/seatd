import { expect, test } from "bun:test";
import { runAgyDesktop } from "../stream-v2/pipe-agy-desktop.service.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionDeps, AgentAnswer, JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * What an `agy` session shows of itself when Desktop asks: the conversation as text, and the skills and memory files in
 * use.
 */

interface Shown {
  ask(request: JsonRecord): Promise<JsonRecord | undefined>;
  say(text: string): Promise<void>;
  leave(): Promise<void>;
}

/** A session with one turn done, in which `agy` said it reads the tests. */
async function sessionWith(edges: Partial<AcpSessionDeps>): Promise<Shown> {
  const agy = createFakeAgy((method, _params, fake): AgentAnswer => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    fake.emit(
      updateOf({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "I read the tests." },
      }),
    );
    return { kind: "result", result: { stopReason: "end_turn" } };
  });
  const transcript: { current: string | undefined } = { current: undefined };
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    existingTranscriptRef: transcript,
    claudeMemory: [
      { path: "/workspace/project/CLAUDE.md", type: "Project", text: "Be brief." },
      { path: "/home/u/.claude/CLAUDE.md", type: "User", text: "Keep calm." },
    ],
    agyRuleFiles: [{ path: "/workspace/project/AGENTS.md", type: "Project", text: "Test first." }],
  });
  const stdin = createLineStream();
  const running = runAgyDesktop({ ...harness.deps, home: "/home/u", ...edges }, stdin.iterable);
  let asked = 0;
  const ask = async (request: JsonRecord): Promise<JsonRecord | undefined> => {
    asked += 1;
    const id = `ask-${asked}`;
    stdin.push(controlLine(id, request));
    await waitUntil(() => findControlReply(harness.emitted, id) !== undefined, `the answer to ${id}`);
    return recordField(findControlReply(harness.emitted, id), "response");
  };
  const say = async (text: string): Promise<void> => {
    const results = (): number => harness.emitted.filter((line) => line.type === "result").length;
    const before = results();
    stdin.push({ type: "user", uuid: `u-${before}`, message: { role: "user", content: text } });
    await waitUntil(() => results() > before, "the turn's result");
    transcript.current = harness.transcriptLines.join("\n");
  };
  await ask({ subtype: "initialize" });
  await say("Run the tests, please");
  return {
    ask,
    say,
    leave: async (): Promise<void> => {
      stdin.end();
      await running;
    },
  };
}

test("the conversation is exported as text named after its day and first words, and again with what was said since", async () => {
  const session = await sessionWith({ now: () => Date.parse("2026-12-25T17:00:22") });
  const first = recordField(await session.ask({ subtype: "export_conversation" }), "response");
  await session.say("And the lint");
  const second = recordField(await session.ask({ subtype: "export_conversation" }), "response");
  await session.leave();

  expect(stringField(first, "text")).toBe("> Run the tests, please\n\nI read the tests.\n");
  expect(stringField(first, "default_filename")).toBe(
    "conversation-2026-12-25-170022-run-the-tests-please.txt",
  );
  expect(stringField(second, "text")).toBe(
    "> Run the tests, please\n\nI read the tests.\n\n> And the lint\n\nI read the tests.\n",
  );
});

test("the skills dialog lists what was found on disk, and what a reload finds after it", async () => {
  const found = [{ name: "review", description: "Reviews a change", hint: "", source: "project" as const }];
  const session = await sessionWith({
    discoverSkills: () =>
      Promise.resolve({ commands: [...found], skillNames: found.map(({ name }) => name) }),
  });
  const before = await session.ask({ subtype: "get_skills_dialog" });
  found.push({ name: "ship", description: "Ships it", hint: "", source: "project" });
  await session.ask({ subtype: "reload_skills" });
  const after = await session.ask({ subtype: "get_skills_dialog" });
  await session.leave();

  expect(before?.response).toEqual({
    skills: [
      wireObject([
        ["name", "review"],
        ["display_name", "review"],
        ["description", "Reviews a change"],
        ["source", "project"],
        ["tokens", expect.any(Number)],
        ["state", "on"],
        ["advertised", true],
        ["handles", {}],
      ]),
    ],
  });
  expect(after?.response).toMatchObject({ skills: [{ name: "review" }, { name: "ship" }] });
});

test("the memory dialog names the files agy is given and those it reads itself, and no memories of its own", async () => {
  const session = await sessionWith({});
  const answer = await session.ask({ subtype: "get_memory_dialog" });
  await session.leave();

  expect(answer?.response).toMatchObject({
    files: [
      {
        kind: "project",
        path: "/workspace/project/CLAUDE.md",
        label: "Project instructions",
        description: "Saved in ./CLAUDE.md",
        exists: true,
      },
      { kind: "user", label: "User instructions", description: "Saved in ~/.claude/CLAUDE.md" },
      { kind: "project", description: "Saved in ./AGENTS.md" },
    ],
    folders: [],
    memories: [],
  });
});
