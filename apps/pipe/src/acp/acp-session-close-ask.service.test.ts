import { expect, test } from "bun:test";
import { controlLine, createLineStream, createSessionHarness } from "./_acp-fake.ts";
import {
  type AgentReply,
  askOf,
  createFakeAgy,
  type FakeAgy,
  questionOf,
  ROSTER_RESULT,
  updateOf,
} from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionDeps, AgentAnswer, TranscriptStore } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * What `agy` asks while the session closes, after it let `agy` go and before it closed `agy`'s connection (the
 * transcript is still being written), is answered on that connection, which `agy` still reads: the call and the
 * question are both refused, as nobody will answer them.
 */

const CARD_ID = "call-1";
const QUESTION_ID = "question-1";
const OWN_CALL = "own-1";

interface HeldTranscript {
  readonly openTranscript: AcpSessionDeps["openTranscript"];
  hold(): void;
  release(): void;
  writes(): number;
}

/** The session's transcript, whose writes wait from `hold` until `release`. */
function heldTranscript(open: AcpSessionDeps["openTranscript"]): HeldTranscript {
  const written = Promise.withResolvers<void>();
  const held: { isHeld: boolean; writes: number } = { isHeld: false, writes: 0 };
  return {
    openTranscript: (sessionId: string): TranscriptStore => {
      const store = open(sessionId);
      return {
        readExisting: () => store.readExisting(),
        appendLine: async (line: string, options?: { readonly isRequired?: boolean }): Promise<void> => {
          if (held.isHeld) {
            held.writes += 1;
            await written.promise;
          }
          return store.appendLine(line, options);
        },
      };
    },
    hold: (): void => {
      held.isHeld = true;
    },
    release: (): void => written.resolve(),
    writes: (): number => held.writes,
  };
}

/** An `agy` that ends its turn when told, then goes on with a call of its own. */
function agyWorkingOn(turn: Promise<AgentAnswer>): FakeAgy {
  return createFakeAgy((method) => {
    if (method === "open" || method === "reopen") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      return turn;
    }
    return { kind: "result", result: {} };
  });
}

function workOnItsOwn(agy: FakeAgy): void {
  agy.emit(updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "more" } }));
  const call = { toolCallId: OWN_CALL, name: "view_file", title: "Read", kind: "read", status: "pending" };
  agy.emit(updateOf({ sessionUpdate: "tool_call", ...call }));
}

function askCardAndQuestion(agy: FakeAgy): void {
  agy.emit(askOf({ toolCallId: CARD_ID, name: "run_command", title: "Run tests", kind: "execute" }));
  agy.emit(questionOf(QUESTION_ID, [{ question: "Which one?", options: ["A", "B"] }]));
}

test("a card and a question agy asks while the close writes the transcript are answered first", async () => {
  const turn = Promise.withResolvers<AgentAnswer>();
  const agy = agyWorkingOn(turn.promise);
  const harness = createSessionHarness({ argv: ["--session-id=desktop-1"], agy });
  const transcript = heldTranscript(harness.deps.openTranscript);
  const resultCount = (): number => harness.emitted.filter((line) => line.type === "result").length;
  const stdin = createLineStream();
  const deps = { ...harness.deps, openTranscript: transcript.openTranscript };
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "user-1", message: { role: "user", content: "go" } });
  await waitUntil(() => agy.calls.some((call) => call.method === "prompt"));
  turn.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => resultCount() > 0);
  transcript.hold();
  workOnItsOwn(agy);
  await waitUntil(() => harness.emitted.some((line) => JSON.stringify(line).includes(OWN_CALL)));
  stdin.end();
  // The close ends `agy`'s own turn, telling its result, and waits for the transcript.
  await waitUntil(() => transcript.writes() > 0 && resultCount() > 1, "the close to wait for the transcript");
  askCardAndQuestion(agy);
  await waitUntil(() => agy.replies.length > 1, "agy's card and question answered");
  const answeredWhileWriting = [...agy.replies];
  const isRecordRemovedWhileWriting = harness.wasRemoved();
  transcript.release();
  await running;

  expect(isRecordRemovedWhileWriting).toBe(false);
  const refused = (id: string): AgentReply => ({
    id,
    decision: "refuse",
    text: expect.stringContaining("nobody can answer"),
  });
  expect(answeredWhileWriting).toEqual([refused(CARD_ID), refused(QUESTION_ID)]);
});
