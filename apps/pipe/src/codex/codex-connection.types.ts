import type { JsonRecord, JsonValue } from "../acp/acp-json.types.ts";

/* The JSON-RPC connection `codex app-server` is spoken to over, before what Codex itself takes is told of it. */

/** `ended` when Codex ended first. */
type CodexAnswer =
  | { readonly kind: "result"; readonly result: JsonRecord }
  | { readonly kind: "refused"; readonly code: number; readonly message: string }
  | { readonly kind: "ended" };

interface CodexRpc {
  request(method: string, params: JsonRecord): Promise<CodexAnswer>;
  post(method: string, params: JsonRecord): number | undefined;
  notify(method: string, params: JsonRecord): boolean;
  respond(id: JsonValue, result: JsonRecord): boolean;
  refuse(id: JsonValue, options: { readonly code: number; readonly message: string }): boolean;
  incoming(): AsyncIterable<JsonRecord>;
  lastWords(): string;
  close(): void;
  /** Settles once the program is gone, which is some time after `close` asked it to go. */
  readonly exited: Promise<unknown>;
}

export type { CodexAnswer, CodexRpc };
