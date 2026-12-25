import { createAsyncQueue } from "../acp/_acp-fake-queue.ts";
import type { JsonRecord, JsonValue } from "../acp/acp-json.types.ts";
import type { CodexAnswer, CodexRpc } from "./codex-connection.types.ts";

/* A JSON-RPC program at the test edge: the test answers its requests, and reads what it was sent. */

/** What the session told the program in answer to one of its requests: a result, or a refusal with its code. */
type RpcReply =
  | { readonly id: JsonValue; readonly result: JsonRecord }
  | { readonly id: JsonValue; readonly code: number; readonly message: string };

interface FakeRpc {
  readonly connection: CodexRpc;
  readonly calls: { readonly method: string; readonly params: JsonRecord }[];
  /** Every answer the session gave to a request the program made, in the order given. */
  readonly replies: RpcReply[];
  emit(message: JsonRecord): void;
  closeIncoming(): void;
}

function createFakeRpc(
  responder: (method: string, params: JsonRecord) => Promise<CodexAnswer> | CodexAnswer,
): FakeRpc {
  const calls: { readonly method: string; readonly params: JsonRecord }[] = [];
  const replies: RpcReply[] = [];
  const channel = createAsyncQueue<JsonRecord>();
  const exited = Promise.withResolvers<void>();
  const end = (): void => {
    channel.end();
    exited.resolve();
  };
  let nextId = 1;
  return {
    calls,
    replies,
    emit: channel.push,
    closeIncoming: end,
    connection: {
      request: async (method: string, params: JsonRecord): Promise<CodexAnswer> => {
        calls.push({ method, params });
        return await responder(method, params);
      },
      post: (method: string, params: JsonRecord): number => {
        calls.push({ method, params });
        const id = nextId;
        nextId += 1;
        return id;
      },
      notify: (method: string, params: JsonRecord): boolean => {
        calls.push({ method, params });
        return true;
      },
      respond: (id: JsonValue, result: JsonRecord): boolean => {
        replies.push({ id, result });
        return true;
      },
      refuse: (id: JsonValue, failure: { readonly code: number; readonly message: string }): boolean => {
        replies.push({ id, code: failure.code, message: failure.message });
        return true;
      },
      incoming: () => channel.iterable,
      lastWords: (): string => "",
      close: end,
      exited: exited.promise,
    },
  };
}

export type { FakeRpc };
export { createFakeRpc };
