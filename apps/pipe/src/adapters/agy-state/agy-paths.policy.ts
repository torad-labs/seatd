type AgyReadMode = "session" | "off";
type AgyRuleName = "AGENTS.md" | "GEMINI.md";

const BRAIN_DIR = "antigravity-cli/brain";
const CATALOG_DIR = "antigravity-cli/mcp";
const MCP_CONFIG = "config/mcp_config.json";
const SUMMARIES_DB = "antigravity-cli/conversation_summaries.db";
const TRANSCRIPT_NAME = "transcript.jsonl";
const FULL_TRANSCRIPT_NAME = "transcript_full.jsonl";
const SESSION_ID = /^[A-Za-z0-9._-]+$/u;
const SERVER_NAME = /^[A-Za-z0-9_-]+$/u;

function absolutePathOf(path: string): string | undefined {
  if (!path.startsWith("/")) {
    return undefined;
  }
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") {
      parts.pop();
    } else if (part !== "" && part !== ".") {
      parts.push(part);
    }
  }
  return `/${parts.join("/")}`;
}

function agyRootOf(home: string): string | undefined {
  return absolutePathOf(`${home}/.gemini`);
}

function pathUnderRoot(root: string, relative: string): string {
  if (root === "/") {
    return `/${relative}`;
  }
  return `${root}/${relative}`;
}

function isWithinRoot(path: string, root: string | undefined): boolean {
  const absolute = absolutePathOf(path);
  return root !== undefined && (absolute === root || absolute?.startsWith(pathUnderRoot(root, "")) === true);
}

function isSessionId(id: string): boolean {
  return SESSION_ID.test(id) && id !== "." && id !== "..";
}

function logsDirOf(id: string): string | undefined {
  if (!isSessionId(id)) {
    return undefined;
  }
  return `${BRAIN_DIR}/${id}/.system_generated/logs`;
}

function ruleRelativeOf(name: string): AgyRuleName | undefined {
  if (name === "AGENTS.md" || name === "GEMINI.md") {
    return name;
  }
  return undefined;
}

function serverDirOf(server: string): string | undefined {
  if (!SERVER_NAME.test(server)) {
    return undefined;
  }
  return `${CATALOG_DIR}/${server}`;
}

export type { AgyReadMode, AgyRuleName };
export {
  agyRootOf,
  BRAIN_DIR,
  CATALOG_DIR,
  FULL_TRANSCRIPT_NAME,
  isSessionId,
  isWithinRoot,
  logsDirOf,
  MCP_CONFIG,
  pathUnderRoot,
  ruleRelativeOf,
  SUMMARIES_DB,
  serverDirOf,
  TRANSCRIPT_NAME,
};
