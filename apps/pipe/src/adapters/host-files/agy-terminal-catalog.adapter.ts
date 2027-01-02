import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { parseJsonRecordLine, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { agyCatalogNameOf } from "../../acp/acp-mcp-status.policy.ts";
import { dirname, join } from "./agy-folder.policy.ts";

function tool(file: string): JsonRecord {
  if (realpathSync(file) !== file) {
    throw new Error("Unexpected tool link");
  }
  const listed = parseJsonRecordLine(readFileSync(file, "utf8"));
  if (!listed || typeof listed.name !== "string") {
    throw new Error("Partial catalog");
  }
  return { name: listed.name, description: stringField(listed, "description") ?? "" };
}
/** What AGY's own catalog, in its profile, lists for each server right now. Read each time, and never written. */
function catalogRows(profile: string, names: readonly string[], off: readonly string[] = []): JsonRecord[] {
  const catalog = join(profile, "mcp");
  return names.map((name) => {
    if (off.includes(name)) {
      return { name, status: "disabled" };
    }
    const path = join(catalog, agyCatalogNameOf(name));
    const tools: JsonRecord[] = [];
    try {
      if (dirname(path) !== catalog || realpathSync(path) !== path) {
        throw new Error("Unaddressed catalog");
      }
      for (const entry of readdirSync(path)
        .sort()
        .filter((file) => file.endsWith(".json"))) {
        tools.push(tool(join(path, entry)));
      }
      if (tools.length > 0) {
        return { name, status: "connected", tools };
      }
    } catch (error: unknown) {
      if (!(error instanceof Error)) {
        throw error;
      }
      // No valid observation yet. Never manufacture a failure from a redraw.
    }
    return { name, status: "pending" };
  });
}

export { catalogRows };
