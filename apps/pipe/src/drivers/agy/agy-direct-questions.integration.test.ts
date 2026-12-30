import { expect, test } from "bun:test";
import { stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { Dispatch } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";

import { scene } from "./_ownership-scene.adapter.ts";

const PARTIAL_COUNT = 5;

test("ordered multi-card answers, concurrent native calls, duplicate replies, partial and cancelled cards", async () => {
  const s = scene();
  try {
    const questions = Array.from({ length: 9 }, (_, i) => ({ question: `Q${i}`, options: ["A", "B"] }));
    const prompt = s.ask("ask_question", "question", { questions });
    const first = required(s.frames.at(-1));
    const other = s.ask("ask_question", "other", { questions: [required(questions[0])] });
    const answer = (id: string, toolUseId: string, answers: JsonRecord): Dispatch | Promise<Dispatch> =>
      s.reply(id, { behavior: "allow", updatedInput: { answers }, [wireNames.toolUseId]: toolUseId });
    expect(first.request).toMatchObject({
      [wireNames.toolName]: "AskUserQuestion",
      [wireNames.nativeToolUseId]: "question",
    });
    expect(answer(prompt.id, "other", { [wireNames.q0]: "A" })).toBe("expired");
    await answer(prompt.id, "question", {
      [wireNames.q0]: "A",
      [wireNames.q1]: "B",
      [wireNames.q2]: "A",
      [wireNames.q3]: "B",
    });
    const second = required(s.frames.at(-1));
    expect(second.request).toMatchObject({ [wireNames.nativeToolUseId]: "question-2" });
    expect(answer(prompt.id, "question", { [wireNames.q0]: "B" })).toBe("expired");
    expect(answer(String(second.request_id), "question", { [wireNames.q4]: "A" })).toBe("expired");
    await answer(other.id, "other", { [wireNames.q0]: "private-other" });
    expect(other.answers).toHaveLength(1);
    await answer(String(second.request_id), "question-2", {
      [wireNames.q4]: "A",
      [wireNames.q5]: "B",
      [wireNames.q6]: "A",
      [wireNames.q7]: "B",
    });
    const third = required(s.frames.at(-1));
    expect(third.request).toMatchObject({ [wireNames.nativeToolUseId]: "question-3" });
    expect(prompt.answers).toEqual([]);
    await answer(String(third.request_id), "question-3", { [wireNames.q8]: "finish" });
    expect(prompt.answers).toHaveLength(1);
    expect(prompt.answers[0]?.reason).toBe(
      'Your questions have been answered: "Q0"="A", "Q1"="B", "Q2"="A", "Q3"="B", "Q4"="A", "Q5"="B", "Q6"="A", "Q7"="B", "Q8"="finish". You can now continue with these answers.',
    );
    expect(s.wall.routes.replies.size).toBe(0);
  } finally {
    await s.close();
  }
});
test("partial answers and cancellation keep the native question address", async () => {
  const s = scene();
  try {
    const questions = Array.from({ length: 9 }, (_, i) => ({ question: `Q${i}`, options: ["A", "B"] }));
    const answer = (id: string, toolUseId: string, answers: JsonRecord): Dispatch | Promise<Dispatch> =>
      s.reply(id, { behavior: "allow", updatedInput: { answers }, [wireNames.toolUseId]: toolUseId });
    for (const cancel of [true, false]) {
      const partial = s.ask("ask_question", "partial", { questions: questions.slice(0, PARTIAL_COUNT) });
      await answer(partial.id, "partial", { [wireNames.q2]: "provided" });
      const id = String(s.frames.at(-1)?.request_id);
      if (cancel) {
        await s.bound.read(encodeDesktop({ type: "control_cancel_request", id }));
      } else {
        await answer(id, "partial-2", { [wireNames.q4]: "last" });
      }
      const text = required(stringField(partial.answers[0], "reason"));
      let selectedOutcome: "review_cancelled" | "partial_answer";
      if (cancel) {
        selectedOutcome = "review_cancelled";
      } else {
        selectedOutcome = "partial_answer";
      }
      expect(text).toContain(selectedOutcome);
      expect(text).toContain("provided");
      expect(text).not.toContain("Q1");
      expect(text).not.toContain("have been answered");
      expect(answer(id, "partial-2", { [wireNames.q4]: "late" })).toBe("expired");
      expect(partial.answers).toHaveLength(1);
    }
    expect(s.wall.routes.replies.size).toBe(0);
  } finally {
    await s.close();
  }
});
