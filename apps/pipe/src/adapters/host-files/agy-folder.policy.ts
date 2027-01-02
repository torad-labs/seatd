const REPEATED_SEPARATOR = /\/{2,}/gu;
const FULL_TRANSCRIPT_NAME = "transcript_full.jsonl";
const MCP_CONFIG_REL = "config/mcp_config.json";
function join(...segments: string[]): string {
  const path = segments.join("/").replace(REPEATED_SEPARATOR, "/");
  if (!path.startsWith("/") || path.split("/").some((part) => part === "." || part === "..")) {
    throw new Error("Expected absolute owner path");
  }
  return path;
}
function dirname(path: string): string {
  return path.slice(0, path.lastIndexOf("/")) || "/";
}

export { dirname, FULL_TRANSCRIPT_NAME, join, MCP_CONFIG_REL };
