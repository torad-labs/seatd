import type { JsonRecord } from "./acp-json.types.ts";

/** What Desktop draws an MCP app's page from: the server's own content, whole, and the page's own data beside it. */
interface AppResult {
  readonly content: readonly JsonRecord[];
  readonly mcpMeta?: JsonRecord;
}

export type { AppResult };
