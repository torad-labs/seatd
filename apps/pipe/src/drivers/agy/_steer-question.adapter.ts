import { ownFolder } from "../../acp/_acp-owned-processes.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { askSession, listenForHooks } from "../../adapters/host-files/agy-hook-socket.adapter.ts";
import type { Observation } from "../../stream/operation.types.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";

interface Fixture {
  answers: JsonRecord[];
  events: Observation[];
  hooks: DirectHooks;
  supply(payload: JsonRecord): void;
  expired: PromiseWithResolvers<void>;
  answer(): void;
}
async function connectQuestion(
  hooks: DirectHooks,
  answers: JsonRecord[],
  expired: PromiseWithResolvers<void>,
): Promise<void> {
  const root = `/tmp/sd-route-${crypto.randomUUID()}`;
  const done = ownFolder(root);
  const ready = Promise.withResolvers<void>();
  const socket = listenForHooks(root, (request): void => {
    const received = hookRunOf({
      ...request,
      gone: expired.promise,
      answer: (response: JsonRecord): void => {
        answers.push(response);
        request.answer(response);
      },
    });
    if (received === undefined) {
      ready.reject(new Error("missing hook"));
      return;
    }
    hooks.take(received);
    ready.resolve();
  });
  const answerReceived = askSession(root, {
    conversationId: "root",
    hookEventName: "PreToolUse",
    stepIdx: 1,
    toolCall: {
      name: "ask_question",
      id: "q",
      args: { questions: [{ question: "Color?", options: ["Red", "Blue"] }] },
    },
  });
  const close = (): void => {
    socket.close();
    done();
  };
  answerReceived.then(close, close);
  expired.promise.then(close, close);
  await Promise.race([ready.promise, answerReceived]);
}
async function fixture(): Promise<Fixture> {
  const answers: JsonRecord[] = [];
  const events: Observation[] = [];
  const expired = Promise.withResolvers<void>();
  const hooks = new DirectHooks(
    (event): void => {
      events.push(event);
    },
    () => "address",
  );
  function supply(payload: JsonRecord): void {
    const hook = hookRunOf({
      payload: { conversationId: "root", ...payload },
      gone: expired.promise,
      answer: (reply: JsonRecord): void => {
        answers.push(reply);
      },
    });
    if (!hook) {
      throw new Error("invalid stimulus");
    }
    hooks.take(hook);
  }
  await connectQuestion(hooks, answers, expired);
  function answer(): void {
    hooks.answer({
      kind: "decision",
      id: "address",
      call: "q",
      verdict: "answer",
      answer: { answers: { "Color?": "Blue" } },
    });
  }
  return { answers, events, hooks, supply, expired, answer };
}

export { connectQuestion, fixture };
