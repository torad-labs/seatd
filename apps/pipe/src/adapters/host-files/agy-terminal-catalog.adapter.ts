import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { parseJsonRecordLine, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { agyCatalogNameOf } from "../../acp/acp-mcp-status.policy.ts";
import { dirname, join } from "./agy-folder.policy.ts";

/** Read only the isolated catalog of this process. A shared account catalog
 * cannot identify which connected owner served a particular server. */
class TerminalCatalog {
  readonly path: string;
  private readonly temporary: boolean;
  constructor(folder: string, namespace: string[], runtime: string, temporary = namespace.length > 0) {
    this.temporary = temporary;
    const target = join(folder, "mcp");
    if (this.temporary) {
      this.path = mkdtempSync(join(dirname(runtime), "seatd-catalog-"));
    } else {
      this.path = target;
    }
    if (this.temporary) {
      namespace.push("--bind", this.path, target);
    } else if (!existsSync(target)) {
      mkdirSync(target, { mode: 0o700 });
    }
    if (realpathSync(this.path) !== this.path) {
      throw new Error("Unexpected catalog link");
    }
  }
  private static tool(file: string): JsonRecord {
    if (realpathSync(file) !== file) {
      throw new Error("Unexpected tool link");
    }
    const tool = parseJsonRecordLine(readFileSync(file, "utf8"));
    if (!tool || typeof tool.name !== "string") {
      throw new Error("Partial catalog");
    }
    return { name: tool.name, description: stringField(tool, "description") ?? "" };
  }
  rows(names: readonly string[], resolve: (name: string) => string = agyCatalogNameOf): JsonRecord[] {
    return names.map((name) => {
      const path = join(this.path, resolve(name));
      const tools: JsonRecord[] = [];
      try {
        if (dirname(path) !== this.path || realpathSync(path) !== path) {
          throw new Error("Unaddressed catalog");
        }
        for (const entry of readdirSync(path)
          .sort()
          .filter((file) => file.endsWith(".json"))) {
          tools.push(TerminalCatalog.tool(join(path, entry)));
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
  close(): void {
    if (this.temporary) {
      rmSync(this.path, { recursive: true, force: true });
    }
  }
}

export { TerminalCatalog };
