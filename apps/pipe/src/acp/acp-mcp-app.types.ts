import type { JsonRecord } from "./acp-json.types.ts";

/** What Desktop draws an MCP app's call from: the content as the model got it, and the app's own data beside it. */
interface AppResult {
  readonly content: readonly JsonRecord[];
  readonly mcpMeta: JsonRecord;
}

export type { AppResult };
