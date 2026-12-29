type AgyRuleName = "AGENTS.md" | "GEMINI.md";

const BRAIN_DIR = "antigravity-cli/brain";
const CATALOG_DIR = "antigravity-cli/mcp";
const MCP_CONFIG = "config/mcp_config.json";
const SUMMARIES_DB = "antigravity-cli/conversation_summaries.db";
/** Written when the password store did not answer: for an hour no `agy` reads the store again (agy 1.6.4). */
const STORE_SILENT_NOTE = "antigravity-cli/cache/antigravity-keyring-unavailable";
/** Touched in `~/.gemini` whenever `agy` signs in or switches accounts. */
const UNIFIED_SESSION_NOTE = "antigravity-unified-session";
const TRANSCRIPT_NAME = "transcript.jsonl";
const FULL_TRANSCRIPT_NAME = "transcript_full.jsonl";
const SESSION_ID = /^[A-Za-z0-9._-]+$/u;
/** The task `agy` makes of a command it leaves running: its conversation, and the name its log bears. */
const TASK = /^(?<conversation>[^/]+)\/(?<name>task-\d+)$/u;
const SERVER_NAME = /^[A-Za-z0-9_-]+$/u;

/** What `agy` reads to know its tools and skills, under the home folder. */
const OWN_READS: readonly string[] = [`.gemini/${CATALOG_DIR}`, ".gemini/config/skills", ".agents/skills"];

/** Where `agy` keeps the conversation's own files, its plan among them, under the home folder. */
function conversationFilesOf(id: string): string {
  return `.gemini/${BRAIN_DIR}/${id}`;
}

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

/** Where `agy` records the active signed-in user scope (`~/.config/antigravity/credential-user-scope`). */
function credentialScopePathOf(home: string | undefined): string | undefined {
  if (home === undefined || home.length === 0) {
    return undefined;
  }
  return absolutePathOf(`${home}/.config/antigravity/credential-user-scope`);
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

function generatedDirOf(id: string, name: "logs" | "tasks"): string | undefined {
  if (!isSessionId(id)) {
    return undefined;
  }
  return `${BRAIN_DIR}/${id}/.system_generated/${name}`;
}

function logsDirOf(id: string): string | undefined {
  return generatedDirOf(id, "logs");
}

/** Where `agy` writes what the task printed: beside the transcript of its conversation (agy 1.6.2). */
function taskLogOf(task: string): string | undefined {
  const { conversation = "", name } = TASK.exec(task)?.groups ?? {};
  const dir = generatedDirOf(conversation, "tasks");
  if (dir === undefined) {
    return undefined;
  }
  return `${dir}/${name}.log`;
}

function serverDirOf(server: string): string | undefined {
  if (!SERVER_NAME.test(server)) {
    return undefined;
  }
  return `${CATALOG_DIR}/${server}`;
}

export type { AgyRuleName };
export {
  agyRootOf,
  BRAIN_DIR,
  CATALOG_DIR,
  conversationFilesOf,
  credentialScopePathOf,
  FULL_TRANSCRIPT_NAME,
  isSessionId,
  isWithinRoot,
  logsDirOf,
  MCP_CONFIG,
  OWN_READS,
  pathUnderRoot,
  STORE_SILENT_NOTE,
  SUMMARIES_DB,
  serverDirOf,
  TRANSCRIPT_NAME,
  taskLogOf,
  UNIFIED_SESSION_NOTE,
};
