import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import type { WebSession } from "../control/web-access.types.ts";
import { requestWebLink } from "../control/web-control-client.adapter.ts";
import { GatewayBrowser } from "./_gateway-browser.adapter.ts";
import page from "./_gateway-page.html";
import { startGateway } from "./gateway.adapter.ts";
import type { GatewayOptions, RunningGateway } from "./gateway.types.ts";

const PUBLIC_ORIGIN = "https://seatd.example.test";
const HTTP_OK = 200;

interface TestDaemon {
  scopedPid: number | undefined;
  readonly seen: JsonValue[];
  stop(): void;
}

function daemonReply(payload: JsonObject, daemon: TestDaemon): JsonValue {
  if ("token" in payload) {
    return {
      ok: true,
      result: {
        authenticated: true,
        protocolVersion: 1,
        writeEnc: ["base64"],
        capabilities: [MANAGED_CAPABILITY.peerAuthority],
      },
    };
  }
  const { args } = payload;
  if (payload.verb === "managedPipe" && isJsonObjectValue(args) && args.op === "peerAuthority") {
    return { ok: true, result: { isAllowed: args.pid !== daemon.scopedPid } };
  }
  return { ok: true, result: { verb: payload.verb ?? "", observed: true } };
}

function startTestDaemon(rootDir: string): TestDaemon {
  const seen: JsonValue[] = [];
  const peers = new Set<Bun.Socket<FrameDecoder>>();
  const listener = Bun.listen<FrameDecoder>({
    unix: `${rootDir}/seatd.sock`,
    socket: {
      open(peer: Bun.Socket<FrameDecoder>): void {
        peer.data = new FrameDecoder();
        peers.add(peer);
      },
      data(peer: Bun.Socket<FrameDecoder>, chunk: Uint8Array): void {
        for (const frame of peer.data.push(chunk).frames) {
          if (frame.kind === "payload" && isJsonObjectValue(frame.payload)) {
            const { payload } = frame;
            seen.push(payload);
            const encoded = encodeFrame(daemonReply(payload, daemon));
            if (encoded.ok) {
              peer.write(encoded.value);
            }
          }
        }
      },
      close(peer: Bun.Socket<FrameDecoder>): void {
        peers.delete(peer);
      },
    },
  });
  const daemon: TestDaemon = {
    scopedPid: undefined,
    seen,
    stop(): void {
      listener.stop(true);
      for (const peer of peers) {
        peer.terminate();
      }
    },
  };
  return daemon;
}
function readSession(payload: unknown): WebSession {
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("credential" in payload) ||
    !("role" in payload) ||
    !("mode" in payload) ||
    !("expiresAt" in payload) ||
    typeof payload.credential !== "string" ||
    typeof payload.role !== "string" ||
    typeof payload.expiresAt !== "number" ||
    (payload.mode !== "watch" && payload.mode !== "control")
  ) {
    throw new Error("Invalid browser session response");
  }
  return {
    credential: payload.credential,
    role: payload.role,
    mode: payload.mode,
    expiresAt: payload.expiresAt,
  };
}

function sessionHeaders(credential: string, origin = PUBLIC_ORIGIN): Headers {
  return new Headers([
    ["Authorization", `Bearer ${credential}`],
    ["Origin", origin],
  ]);
}

class GatewayWorld {
  readonly rootDir: string;
  readonly daemon: TestDaemon;
  readonly gateway: RunningGateway;
  readonly endpoint: string;
  readonly options: GatewayOptions;
  readonly #browsers: GatewayBrowser[] = [];

  constructor(options: GatewayOptions, daemon: TestDaemon, gateway: RunningGateway) {
    this.rootDir = options.rootDir;
    this.options = options;
    this.daemon = daemon;
    this.gateway = gateway;
    this.endpoint = `http://127.0.0.1:${gateway.port}`;
  }

  async pair(
    role: string,
    isControl = false,
  ): Promise<{ readonly session: WebSession; readonly replay: Response }> {
    const link = await requestWebLink({ rootDir: this.rootDir, role, isControl });
    const code = new URLSearchParams(new URL(link.url).hash.slice(1)).get("code") ?? "";
    const request = (): Promise<Response> =>
      fetch(`${this.endpoint}/api/pair`, {
        method: "POST",
        headers: new Headers([
          ["Origin", PUBLIC_ORIGIN],
          ["Content-Type", "application/json"],
        ]),
        body: JSON.stringify({ code }),
      });
    const response = await request();
    if (response.status !== HTTP_OK) {
      throw new Error("Browser invitation refused");
    }
    const session = readSession(await response.json());
    return { session, replay: await request() };
  }

  connect(session: WebSession): GatewayBrowser {
    const browser = new GatewayBrowser({
      port: this.gateway.port,
      credential: session.credential,
      origin: PUBLIC_ORIGIN,
    });
    this.#browsers.push(browser);
    return browser;
  }

  async stop(): Promise<void> {
    for (const browser of this.#browsers) {
      browser.socket.close();
    }
    await this.gateway.stop();
    this.daemon.stop();
    await Bun.spawn(["rm", "-rf", "--", this.rootDir]).exited;
  }
}

async function createGatewayWorld(): Promise<GatewayWorld> {
  const created = Bun.spawn(["mktemp", "-d", "/tmp/seatd-web-test-XXXXXX"], { stdout: "pipe" });
  const rootDir = (await new Response(created.stdout).text()).trim();
  if ((await created.exited) !== 0) {
    throw new Error("Cannot create gateway test root");
  }
  let daemon: TestDaemon | undefined;
  try {
    await Promise.all([
      Bun.write(`${rootDir}/host.token`, "test-host-role-token"),
      Bun.write(`${rootDir}/observer.token`, "test-observer-role-token"),
    ]);
    daemon = startTestDaemon(rootDir);
    const options: GatewayOptions = {
      rootDir,
      hostname: "127.0.0.1",
      port: 0,
      publicOrigin: PUBLIC_ORIGIN,
      page,
    };
    return new GatewayWorld(options, daemon, await startGateway(options));
  } catch (error) {
    daemon?.stop();
    await Bun.spawn(["rm", "-rf", "--", rootDir]).exited;
    throw error;
  }
}

export { createGatewayWorld, PUBLIC_ORIGIN, sessionHeaders };
