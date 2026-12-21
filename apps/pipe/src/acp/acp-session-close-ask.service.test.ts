import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, AcpSessionDeps, JsonRecord, TranscriptStore } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * What `agy` asks while the session closes, after it let `agy` go and before it closed `agy`'s connection (the
 * transcript is still being written), is answered on that connection, which `agy` still reads: a card is cancelled and
 * a question declined, as nobody will answer them.
 */

const CARD_ID = 1003;
const QUESTION_ID = 1004;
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
function agyWorkingOn(turn: Promise<AcpAnswer>): FakeAgy {
  return createFakeAgy((method) => {
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return turn;
    }
    return { kind: "result", result: {} };
  });
}

function workOnItsOwn(agy: FakeAgy): void {
  agy.emit(updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "more" } }));
  const call = { toolCallId: OWN_CALL, title: "Read", kind: "read", status: "pending" };
  agy.emit(updateEnvelope({ sessionUpdate: "tool_call", ...call }));
}

function askCardAndQuestion(agy: FakeAgy): void {
  const sessionId = "agy-sess-1";
  const toolCall = { toolCallId: "call-1" };
  const card = { method: "session/request_permission", params: { sessionId, toolCall } };
  agy.emit({ jsonrpc: "2.0", id: CARD_ID, ...card });
  agy.emit({ jsonrpc: "2.0", id: QUESTION_ID, method: "elicitation/create", params: { sessionId } });
}

test("a card and a question agy asks while the close writes the transcript are answered first", async () => {
  const turn = Promise.withResolvers<AcpAnswer>();
  const agy = agyWorkingOn(turn.promise);
  const harness = createSessionHarness({ argv: ["--session-id=desktop-1"], agy });
  const transcript = heldTranscript(harness.deps.openTranscript);
  const resultCount = (): number => harness.emitted.filter((line) => line.type === "result").length;
  const stdin = createLineStream();
  const deps = { ...harness.deps, openTranscript: transcript.openTranscript };
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "user-1", message: { role: "user", content: "go" } });
  await waitUntil(() => agy.calls.some((call) => call.method === "session/prompt"));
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
  const answeredWhileWriting: JsonRecord[] = agy.replies.map((reply) => ({ ...reply }));
  const isRecordRemovedWhileWriting = harness.wasRemoved();
  transcript.release();
  await running;

  expect(isRecordRemovedWhileWriting).toBe(false);
  expect(answeredWhileWriting).toEqual([
    { id: CARD_ID, result: { outcome: { outcome: "cancelled" } } },
    { id: QUESTION_ID, result: { action: "cancel" } },
  ]);
});
