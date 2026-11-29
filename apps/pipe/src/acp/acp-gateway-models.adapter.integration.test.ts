import { expect, test } from "bun:test";
import { fetchGatewayModelIds } from "./acp-gateway-models.adapter.ts";

/*
 * Integration test for the gateway model fetch against real servers on 127.0.0.1: Desktop's key reaches a loopback
 * gateway over a direct connection even when the environment names an HTTP proxy, which Bun's fetch would otherwise
 * send it through, and a base URL that is not plain loopback HTTP(S) sends nothing at all, even when the request
 * would otherwise have landed on the same gateway. Each test has its own servers, since this file's tests run
 * concurrently.
 */

const DESKTOP_KEY = "sk-desktop-test-key-41";
const GATEWAY_MODELS = ["claude-opus-5-5", "claude-antigravity--gem-4-neon"];
const KEYED_REQUEST: SeenRequest = {
  path: "/door/v1/models",
  authorization: `Bearer ${DESKTOP_KEY}`,
  apiKey: DESKTOP_KEY,
};
const PROXY_VARIABLES = ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"];
const NO_PROXY_VARIABLES = ["no_proxy", "NO_PROXY"];
const TEMPORARY_REDIRECT = 307;
const PROXY_ANSWER =
  'HTTP/1.1 200 OK\r\ncontent-length: 25\r\nconnection: close\r\n\r\n{"data":[{"id":"proxied"}]}';

interface SeenRequest {
  readonly path: string;
  readonly authorization: string | null;
  readonly apiKey: string | null;
}

/** A loopback gateway that records every request it is sent and answers with its model list. */
function startGateway(): { readonly server: Bun.Server<undefined>; readonly seen: SeenRequest[] } {
  const seen: SeenRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request: Request): Response => {
      seen.push({
        path: new URL(request.url).pathname,
        authorization: request.headers.get("authorization"),
        apiKey: request.headers.get("x-api-key"),
      });
      return Response.json({ data: GATEWAY_MODELS.map((id) => ({ id })) });
    },
  });
  return { server, seen };
}

interface LoopbackProxy {
  readonly listener: Bun.TCPSocketListener<undefined>;
  /** Every byte the proxy has been sent: a proxied request, or a `CONNECT` for `https`. */
  bytes(): number;
}

/** A loopback proxy that answers anything it is sent as if it were the gateway, and counts what it was sent. */
function startProxy(): LoopbackProxy {
  let received = 0;
  const listener = Bun.listen<undefined>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        received += chunk.byteLength;
        socket.end(PROXY_ANSWER);
      },
    },
  });
  return { listener, bytes: (): number => received };
}

/** Runs `body` with every proxy variable naming `proxyUrl` and nothing exempt from it, then restores them. */
async function withProxyEnvironment(proxyUrl: string, body: () => Promise<void>): Promise<void> {
  const saved = new Map([...PROXY_VARIABLES, ...NO_PROXY_VARIABLES].map((name) => [name, Bun.env[name]]));
  for (const name of PROXY_VARIABLES) {
    Bun.env[name] = proxyUrl;
  }
  for (const name of NO_PROXY_VARIABLES) {
    Bun.env[name] = "";
  }
  try {
    await body();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete Bun.env[name];
      } else {
        Bun.env[name] = value;
      }
    }
  }
}

/** `base` with a user name and password in it, built so no credential is a literal. */
function withPassword(base: URL): string {
  const url = new URL("/door", base);
  url.username = "user";
  url.password = "secret";
  return url.href;
}

function envOf(baseUrl: string): Readonly<Record<string, string | undefined>> {
  return Object.fromEntries([
    ["ANTHROPIC_BASE_URL", baseUrl],
    ["ANTHROPIC_AUTH_TOKEN", DESKTOP_KEY],
  ]);
}

test("a loopback gateway is asked for its models with Desktop's key", async () => {
  const gateway = startGateway();
  try {
    const ids = await fetchGatewayModelIds(envOf(`http://127.0.0.1:${gateway.server.port}/door/`));

    expect(ids).toEqual(GATEWAY_MODELS);
    expect(gateway.seen).toEqual([KEYED_REQUEST]);
  } finally {
    await gateway.server.stop(true);
  }
});

test("with a proxy in the environment, the key goes straight to the loopback gateway and never to the proxy", async () => {
  const gateway = startGateway();
  const proxy = startProxy();
  const found: (readonly string[])[] = [];
  try {
    await withProxyEnvironment(`http://127.0.0.1:${proxy.listener.port}`, async () => {
      const { port } = gateway.server;
      found.push(await fetchGatewayModelIds(envOf(`http://127.0.0.1:${port}/door`)));
      found.push(await fetchGatewayModelIds(envOf(`http://localhost:${port}/door`)));
      // An https gateway is reached directly too. This one speaks plain HTTP, so the handshake fails before any key.
      found.push(await fetchGatewayModelIds(envOf(`https://127.0.0.1:${port}/door`)));
    });

    expect(proxy.bytes()).toBe(0);
    expect(found).toEqual([GATEWAY_MODELS, GATEWAY_MODELS, []]);
    expect(gateway.seen).toEqual([KEYED_REQUEST, KEYED_REQUEST]);
  } finally {
    await gateway.server.stop(true);
    proxy.listener.stop(true);
  }
});

test("a base URL with userinfo or a non-loopback host sends no request and yields no models", async () => {
  const gateway = startGateway();
  try {
    const { port } = gateway.server;
    for (const refused of [
      withPassword(gateway.server.url),
      `http://localhost@127.0.0.1:${port}/door`,
      `http://evil.com#@127.0.0.1:${port}`,
      "https://gateway.example.com/door",
    ]) {
      expect(await fetchGatewayModelIds(envOf(refused))).toEqual([]);
    }

    expect(gateway.seen).toEqual([]);
  } finally {
    await gateway.server.stop(true);
  }
});

test("a gateway's redirect is refused, so the key follows it nowhere", async () => {
  const elsewhere = startGateway();
  const redirecting = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (): Response =>
      Response.redirect(new URL("/door/v1/models", elsewhere.server.url).href, TEMPORARY_REDIRECT),
  });
  try {
    expect(await fetchGatewayModelIds(envOf(`http://127.0.0.1:${redirecting.port}/door`))).toEqual([]);
    expect(elsewhere.seen).toEqual([]);
  } finally {
    await redirecting.stop(true);
    await elsewhere.server.stop(true);
  }
});
