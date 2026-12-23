import { expect, test } from "bun:test";
import { controlLine, createLineStream, createSessionHarness } from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import type { JsonRecord } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * A peer message the bridge gave `agy` and never showed, because the bridge died first, is handed to the next
 * conversation as unanswered. Once that conversation has answered it, the message is history: no conversation opened
 * later is told again that it waits for an answer, however many resumes `agy` refuses.
 */

const PEER_WORDS = "the cache is stale";
const UNANSWERED = "Unanswered messages";

const INTERRUPTED = [
  JSON.stringify({ type: "user", uuid: "prior-u1", message: { role: "user", content: "We are debugging." } }),
  JSON.stringify({
    type: "queue-operation",
    operation: "enqueue",
    commandUuid: "p-1",
    content: PEER_WORDS,
    origin: { kind: "peer", from: "builder" },
  }),
  JSON.stringify({ type: "queue-operation", operation: "dequeue", commandUuid: "p-1" }),
  JSON.stringify({
    type: "assistant",
    uuid: "prior-a1",
    message: { role: "assistant", content: [{ type: "text", text: "Checking the build." }] },
  }),
].join("\n");

/** An `agy` that refuses every resume, so each open is a conversation that holds nothing, and answers each prompt. */
function createForgetfulAgy(prompts: JsonRecord[]): FakeAgy {
  return createFakeAgy(async (method, params, self) => {
    if (method === "reopen") {
      return { kind: "refused", message: "session not found" };
    }
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      prompts.push(params);
      self.emit(
        updateOf({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Cleared it." },
        }),
      );
      await Promise.resolve();
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

/** Opens the conversation on what the transcript holds, sends one message, and lets its turn end. */
async function reopened(
  transcript: string,
  message: { readonly uuid: string; readonly words: string },
): Promise<{ readonly firstPrompt: string; readonly transcript: string }> {
  const prompts: JsonRecord[] = [];
  const harness = createSessionHarness({
    argv: ["--resume=claude-sess-99", "--model=claude-antigravity--gem-4-neon"],
    agy: createForgetfulAgy(prompts),
    existingTranscript: transcript,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: message.uuid, message: { role: "user", content: message.words } });
  stdin.end();
  await running;
  return {
    firstPrompt: JSON.stringify(prompts[0]),
    transcript: [transcript, ...harness.transcriptLines].join("\n"),
  };
}

test("a peer message a conversation was handed and answered is history to the next one, never unanswered again", async () => {
  const first = await reopened(INTERRUPTED, { uuid: "u-2", words: "Continue please" });
  const second = await reopened(first.transcript, { uuid: "u-3", words: "And the tests?" });

  expect(first.firstPrompt).toContain(UNANSWERED);
  expect(first.firstPrompt).toContain(PEER_WORDS);
  expect(second.firstPrompt).not.toContain(UNANSWERED);
  // Its words are told once, in their place: after the turn it arrived in, before the turn that answered it.
  expect(second.firstPrompt.split(PEER_WORDS)).toHaveLength(2);
  expect(second.firstPrompt.indexOf(PEER_WORDS)).toBeGreaterThan(
    second.firstPrompt.indexOf("We are debugging."),
  );
  expect(second.firstPrompt.indexOf(PEER_WORDS)).toBeLessThan(second.firstPrompt.indexOf("Continue please"));
});
