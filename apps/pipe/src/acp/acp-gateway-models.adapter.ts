import { errorCode } from "./acp-error.policy.ts";
import {
  gatewayAuthHeadersOf,
  gatewayModelsUrlOf,
  parseGatewayModelIds,
} from "./acp-gateway-models.policy.ts";

/*
 * Best-effort loopback fetch of `GET ${ANTHROPIC_BASE_URL}/v1/models` with a tight timeout so ACP/Codex sessions
 * learn canonical Splice/gateway model IDs without ever delaying or failing startup. Desktop's key is sent only to
 * a loopback gateway (`gatewayModelsUrlOf`), and only over a direct connection to it: `proxy: false` makes Bun's
 * fetch ignore `http_proxy`, `https_proxy` and `all_proxy`, which it otherwise honors even for 127.0.0.1, so no
 * proxy ever sees the key. An `https` loopback gateway is reached the same direct way, its certificate verified as
 * usual. Any other base URL is never asked, redirects are refused, and no failure is logged.
 */

const GATEWAY_MODELS_TIMEOUT_MS = 500;

async function fetchGatewayModelIds(
  env: Readonly<Record<string, string | undefined>>,
): Promise<readonly string[]> {
  const url = gatewayModelsUrlOf(env);
  if (url === undefined) {
    return [];
  }
  try {
    const response = await fetch(url, {
      headers: gatewayAuthHeadersOf(env),
      proxy: false,
      redirect: "error",
      signal: AbortSignal.timeout(GATEWAY_MODELS_TIMEOUT_MS),
    });
    if (!response.ok) {
      return [];
    }
    const parsed: unknown = await response.json();
    return parseGatewayModelIds(parsed);
  } catch (error: unknown) {
    if (error instanceof SyntaxError || error instanceof TypeError) {
      return [];
    }
    if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")) {
      return [];
    }
    if (errorCode(error) !== undefined) {
      return [];
    }
    throw error;
  }
}

export { fetchGatewayModelIds };
