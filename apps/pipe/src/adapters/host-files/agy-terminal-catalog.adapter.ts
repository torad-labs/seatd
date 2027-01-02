import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { parseJsonRecordLine, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { agyCatalogNameOf, appUriOf, mcpStatusRecordOf } from "../../acp/acp-mcp-status.policy.ts";
import type { McpToolSummary } from "../../acp/acp-mcp-status.types.ts";
import { dirname, join } from "./agy-folder.policy.ts";
import { type RegisteredMcpEntry, readOwnUserMcpServers } from "./agy-mcp-config-files.adapter.ts";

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
  private static toolSummary(file: string): McpToolSummary {
    if (realpathSync(file) !== file) {
      throw new Error("Unexpected tool link");
    }
    const tool = parseJsonRecordLine(readFileSync(file, "utf8"));
    if (!tool || typeof tool.name !== "string") {
      throw new Error("Partial catalog");
    }
    return {
      name: tool.name,
      description: stringField(tool, "description") ?? "",
      resourceUri: appUriOf(tool),
    };
  }
  private readCatalogTools(catalogKey: string): McpToolSummary[] {
    const path = join(this.path, catalogKey);
    const tools: McpToolSummary[] = [];
    try {
      if (dirname(path) !== this.path || realpathSync(path) !== path) {
        throw new Error("Unaddressed catalog");
      }
      for (const entry of readdirSync(path)
        .sort()
        .filter((file) => file.endsWith(".json"))) {
        tools.push(TerminalCatalog.toolSummary(join(path, entry)));
      }
    } catch (error: unknown) {
      if (!(error instanceof Error)) {
        throw error;
      }
      // No valid observation yet. Never manufacture a failure from a redraw.
    }
    return tools;
  }
  clearServer(catalogKey: string): void {
    const path = join(this.path, catalogKey);
    if (dirname(path) === this.path && existsSync(path) && realpathSync(path) === path) {
      rmSync(path, { recursive: true, force: true });
    }
  }
  rows(names: readonly string[], resolve: (name: string) => string = agyCatalogNameOf): JsonRecord[] {
    return names.map((name) => {
      const tools = this.readCatalogTools(resolve(name)).map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
      }));
      if (tools.length > 0) {
        return { name, status: "connected", tools };
      }
      return { name, status: "pending" };
    });
  }
  private static resolveStatus(isDisabled: boolean, toolCount: number): "connected" | "pending" | "disabled" {
    if (isDisabled) {
      return "disabled";
    }
    if (toolCount > 0) {
      return "connected";
    }
    return "pending";
  }
  private statusRecord(options: {
    readonly name: string;
    readonly catalogKey: string;
    readonly isDisabled: boolean;
    readonly scope: "dynamic" | "user";
    readonly transport: RegisteredMcpEntry["transport"];
  }): JsonRecord {
    const tools = this.readCatalogTools(options.catalogKey);
    const status = TerminalCatalog.resolveStatus(options.isDisabled, tools.length);
    return mcpStatusRecordOf({
      name: options.name,
      status,
      scope: options.scope,
      transport: options.transport,
      ...(tools.length > 0 && { tools }),
    });
  }
  statusRows(registered: readonly RegisteredMcpEntry[], profile = ""): JsonRecord[] {
    const records: JsonRecord[] = [];
    const seenKeys = new Set<string>();
    for (const entry of registered) {
      seenKeys.add(entry.name);
      seenKeys.add(agyCatalogNameOf(entry.name));
      records.push(
        this.statusRecord({
          name: entry.name,
          catalogKey: entry.catalogKey,
          isDisabled: entry.isDisabled,
          scope: "dynamic",
          transport: entry.transport,
        }),
      );
    }
    for (const own of readOwnUserMcpServers(profile)) {
      const catalogKey = agyCatalogNameOf(own.name);
      if (!(seenKeys.has(own.name) || seenKeys.has(catalogKey))) {
        records.push(
          this.statusRecord({
            name: own.name,
            catalogKey,
            isDisabled: own.isDisabled,
            scope: "user",
            transport: own.transport,
          }),
        );
      }
    }
    return records;
  }
  close(): void {
    if (this.temporary) {
      rmSync(this.path, { recursive: true, force: true });
    }
  }
}

export { TerminalCatalog };
