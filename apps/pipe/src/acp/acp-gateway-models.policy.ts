import { arrayField, isJsonRecord, stringField } from "./acp-json.policy.ts";

/*
 * Pure discovery and formatting of live gateway model IDs (`GET ${ANTHROPIC_BASE_URL}/v1/models`) so `agy` and
 * Codex sessions always see the exact canonical IDs served by Splice/Anthropic without hardcoding model names.
 * Desktop's key goes only to a gateway on this machine's loopback: any other base URL is never asked.
 */

const TRAILING_SLASHES = /\/+$/u;
const PROVIDER_SEPARATOR = "--";
const SAFE_MODEL_ID_PATTERN = /^[A-Za-z0-9._:/@-]{1,128}$/u;
const MODEL_GUIDE_SERVERS = new Set(["ccd_session", "ccd_session_mgmt"]);
const DEFAULT_GROUP_LABEL = "Anthropic / default";
const GATEWAY_PROTOCOLS = new Set(["http:", "https:"]);
/** Loopback host names exactly as `URL.hostname` gives them, IPv6 in brackets. */
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Whether `url` is plain HTTP(S) to this machine's loopback, with no user name or password in it. */
function isLoopbackGateway(url: URL): boolean {
  const hasUserinfo = url.username.length > 0 || url.password.length > 0;
  return GATEWAY_PROTOCOLS.has(url.protocol) && !hasUserinfo && LOOPBACK_HOSTNAMES.has(url.hostname);
}

/**
 * Resolves `${ANTHROPIC_BASE_URL}/v1/models` only when that URL is a loopback HTTP(S) gateway, so Desktop's key is
 * never sent off the machine. Anything else, a look-alike host or one hidden behind userinfo included, is undefined.
 */
function gatewayModelsUrlOf(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const raw = env.ANTHROPIC_BASE_URL?.trim() ?? "";
  if (!URL.canParse(raw)) {
    return undefined;
  }
  const url = new URL(raw);
  if (!isLoopbackGateway(url)) {
    return undefined;
  }
  return `${url.origin}${url.pathname.replace(TRAILING_SLASHES, "")}/v1/models`;
}

/** Builds optional bearer / API-key headers for querying the configured gateway's `/v1/models`. */
function gatewayAuthHeadersOf(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const token = env.ANTHROPIC_AUTH_TOKEN?.trim() || env.ANTHROPIC_API_KEY?.trim();
  if (token === undefined || token.length === 0) {
    return {};
  }
  return { authorization: `Bearer ${token}`, "x-api-key": token };
}

/** Extracts unique safe model IDs from an OpenAI/Anthropic `/v1/models` JSON payload. */
function parseGatewayModelIds(body: unknown): readonly string[] {
  if (!isJsonRecord(body)) {
    return [];
  }
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const entry of arrayField(body, "data")) {
    if (isJsonRecord(entry)) {
      const id = stringField(entry, "id")?.trim();
      if (id !== undefined && SAFE_MODEL_ID_PATTERN.test(id) && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
  }
  return ids;
}

function groupKeyOf(modelId: string): string {
  const sep = modelId.indexOf(PROVIDER_SEPARATOR);
  if (sep === -1) {
    return DEFAULT_GROUP_LABEL;
  }
  return `${modelId.slice(0, sep + PROVIDER_SEPARATOR.length)}`;
}

function compareGroupKeys(left: string, right: string): number {
  if (left === DEFAULT_GROUP_LABEL) {
    return -1;
  }
  if (right === DEFAULT_GROUP_LABEL) {
    return 1;
  }
  return left.localeCompare(right);
}

/** Formats live gateway model IDs grouped deterministically by provider prefix for MCP `instructions.md` and Codex guidance. */
function gatewayModelsNoteOf(modelIds: readonly string[]): string | undefined {
  if (modelIds.length === 0) {
    return undefined;
  }
  const groups = new Map<string, string[]>();
  for (const id of modelIds) {
    if (SAFE_MODEL_ID_PATTERN.test(id)) {
      const key = groupKeyOf(id);
      const list = groups.get(key) ?? [];
      list.push(id);
      groups.set(key, list);
    }
  }
  if (groups.size === 0) {
    return undefined;
  }
  const lines: string[] = [
    "## Live Gateway Model IDs",
    "Pass the requested canonical ID below verbatim as `model` to `start_session` or `set_session_model`, including IDs from other model families served by this gateway. Desktop still applies its model-selection rules. Omit `model` in `start_session` only to inherit the current model; do not guess from names or prefixes.",
  ];
  for (const group of [...groups.keys()].sort(compareGroupKeys)) {
    const ids = [...(groups.get(group) ?? [])].sort((left, right) => left.localeCompare(right));
    let label = `\`${group}\``;
    if (group === DEFAULT_GROUP_LABEL) {
      label = DEFAULT_GROUP_LABEL;
    }
    lines.push(`- ${label}: ${ids.map((id) => `\`${id}\``).join(", ")}`);
  }
  return lines.join("\n");
}

/** Returns `note` only for Desktop MCP servers whose tools accept model IDs (`ccd_session`, `ccd_session_mgmt`). */
function gatewayModelsNoteForServer(serverName: string, note: string | undefined): string | undefined {
  if (note === undefined || !MODEL_GUIDE_SERVERS.has(serverName)) {
    return undefined;
  }
  return note;
}

/** The gateway's model ids, or why there are none. */
type GatewayModels =
  | { readonly kind: "ids"; readonly ids: readonly string[] }
  | { readonly kind: "none"; readonly reason: string };

export type { GatewayModels };
export {
  gatewayAuthHeadersOf,
  gatewayModelsNoteForServer,
  gatewayModelsNoteOf,
  gatewayModelsUrlOf,
  parseGatewayModelIds,
};
