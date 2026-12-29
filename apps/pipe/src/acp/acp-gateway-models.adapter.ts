import { codeOf } from "@seatd/protocol/thrown-error";
import {
  type GatewayModels,
  gatewayAuthHeadersOf,
  gatewayModelsUrlOf,
  parseGatewayModelIds,
} from "./acp-gateway-models.policy.ts";

/*
 * Loopback fetch of `GET ${ANTHROPIC_BASE_URL}/v1/models`, bounded so it never holds a session's start for long.
 * Desktop's key is sent only to a loopback gateway (`gatewayModelsUrlOf`), and only over a direct connection to it:
 * `proxy: false` makes Bun's fetch ignore `http_proxy`, `https_proxy` and `all_proxy`, which it otherwise honors even
 * for 127.0.0.1, so no proxy ever sees the key. An `https` loopback gateway is reached the same direct way, its
 * certificate verified as usual. Any other base URL is never asked and redirects are refused. A list that could not
 * be had comes back as the reason, in words that carry no address and no key, for the session to say.
 */

const GATEWAY_MODELS_TIMEOUT_MS = 2000;
/** The Codex translator's bound, which holds its `initialize` reply. */
const CODEX_GATEWAY_MODELS_TIMEOUT_MS = 500;

function failureOf(error: unknown): Extract<GatewayModels, { kind: "none" }> {
  if (error instanceof SyntaxError) {
    return { kind: "none", reason: "the gateway's answer was not a model list" };
  }
  if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return { kind: "none", reason: "the gateway did not answer in time" };
  }
  if (error instanceof TypeError || codeOf(error) !== undefined) {
    return { kind: "none", reason: "the gateway could not be reached" };
  }
  throw error;
}

async function readGatewayModels(
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs: number = GATEWAY_MODELS_TIMEOUT_MS,
): Promise<GatewayModels> {
  const url = gatewayModelsUrlOf(env);
  if (url === undefined) {
    return { kind: "none", reason: "no gateway on this machine is configured" };
  }
  try {
    const response = await fetch(url, {
      headers: gatewayAuthHeadersOf(env),
      proxy: false,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return { kind: "none", reason: `the gateway answered HTTP ${response.status}` };
    }
    const parsed: unknown = await response.json();
    const ids = parseGatewayModelIds(parsed);
    if (ids.length === 0) {
      return { kind: "none", reason: "the gateway listed no models" };
    }
    return { kind: "ids", ids };
  } catch (error: unknown) {
    return failureOf(error);
  }
}

/** The gateway's model ids, and none when they could not be had (`seatd-pipe --codex`). */
async function fetchGatewayModelIds(
  env: Readonly<Record<string, string | undefined>>,
): Promise<readonly string[]> {
  const models = await readGatewayModels(env, CODEX_GATEWAY_MODELS_TIMEOUT_MS);
  if (models.kind === "ids") {
    return models.ids;
  }
  return [];
}

export { fetchGatewayModelIds, readGatewayModels };
