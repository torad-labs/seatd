import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import { readInboundFrame } from "@seatd/protocol/inbound-frame";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { ResponseFrame } from "@seatd/protocol/messages.types";

const REPLY_TIMEOUT_MS = 15_000;
const DATE_CHARACTERS = 10;
const SECOND_CHARACTERS = 19;
type NativeSocketConstructor = typeof WebSocket & {
  new (url: string | URL, options: Bun.WebSocketOptions): WebSocket;
};

// The shared type program includes DOM, whose constructor omits Bun's native options signature.
// Establish the native runtime before narrowing its constructor to Bun's own option type.
function isNativeSocket(candidate: unknown): candidate is NativeSocketConstructor {
  return candidate === WebSocket && Bun.version.length > 0;
}

interface GatewayRequest {
  readonly origin: string;
  readonly credential: string;
  readonly verb: string;
  readonly args: JsonObject;
}

function responsesOf(decoder: FrameDecoder, chunk: unknown): readonly ResponseFrame[] {
  if (!(chunk instanceof ArrayBuffer)) {
    throw new Error("Gateway fixture received a nonbinary frame.");
  }
  const decoded = decoder.push(new Uint8Array(chunk));
  if (decoded.hasHitFrameCap) {
    throw new Error("Gateway fixture exceeded the frame cap.");
  }
  return decoded.frames.map((candidate) => {
    if (candidate.kind === "malformed") {
      throw new Error("Gateway fixture received a malformed frame.");
    }
    const parsed = readInboundFrame(candidate.payload);
    if (!parsed.ok || parsed.value.kind !== "response") {
      throw new Error("Gateway fixture received an unexpected message.");
    }
    return parsed.value.response;
  });
}

/** Exercise the gateway's public framed WebSocket interface, never daemon storage or application internals. */
function callGateway(request: GatewayRequest): Promise<JsonValue> {
  const url = new URL("/api/terminal", request.origin);
  if (url.protocol === "https:") {
    url.protocol = "wss:";
  } else {
    url.protocol = "ws:";
  }
  const frame = encodeFrame({ verb: request.verb, args: request.args });
  if (!frame.ok) {
    throw new Error("The fixture request exceeds the frame limit.");
  }
  const runtimeSocket: unknown = WebSocket;
  if (!isNativeSocket(runtimeSocket)) {
    throw new Error("The real gateway fixture requires Bun's native WebSocket client.");
  }
  return new Promise((resolve, reject) => {
    const socket = new runtimeSocket(url, {
      protocols: ["seatd-v1", `seatd-session.${request.credential}`],
      headers: { origin: request.origin },
    });
    socket.binaryType = "arraybuffer";
    const decoder = new FrameDecoder();
    let isAuthenticated = false;
    const timer = setTimeout(() => {
      reject(new Error(`Gateway ${request.verb} timed out.`));
      socket.close();
    }, REPLY_TIMEOUT_MS);
    const fail = (reason: string): void => {
      clearTimeout(timer);
      reject(new Error(reason));
      socket.close();
    };
    socket.addEventListener("error", () => fail("Gateway fixture connection failed."));
    socket.addEventListener("close", (event: CloseEvent) => {
      clearTimeout(timer);
      reject(new Error(`Gateway fixture closed before its reply (${event.code}: ${event.reason}).`));
    });
    socket.addEventListener("message", (event: MessageEvent<unknown>) => {
      try {
        for (const response of responsesOf(decoder, event.data)) {
          if (!response.ok) {
            throw new Error(`Gateway ${request.verb} refused: ${response.reason}`);
          }
          if (isAuthenticated) {
            clearTimeout(timer);
            resolve(response.result);
            socket.close();
          } else {
            isAuthenticated = true;
            socket.send(new Uint8Array(frame.value));
          }
        }
      } catch (error) {
        fail(String(error));
      }
    });
  });
}

type GatewayCall = (verb: string, args: JsonObject) => Promise<JsonValue>;

/** Calls the gateway as the browser session that holds `credential`. */
function gatewayFor(origin: string, credential: string): GatewayCall {
  return (verb: string, args: JsonObject): Promise<JsonValue> =>
    callGateway({ origin, credential, verb, args });
}

interface InspectorWriter {
  readonly declaration: JsonObject;
  remove(): Promise<void>;
}

/** Two real writable session files make automatic selection ambiguous without any program-specific test hook. */
async function createInspectorWriter(seat: string): Promise<InspectorWriter> {
  const folder = `/tmp/seatd-inspector-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const day = now.slice(0, DATE_CHARACTERS).replaceAll("-", "/");
  const stamp = now.slice(0, SECOND_CHARACTERS).replaceAll(":", "-");
  const home = `${folder}/head`;
  const provider = `${folder}/bin/codex`;
  const sessions = `${home}/sessions/${day}`;
  const made = Bun.spawn(["mkdir", "-p", `${folder}/bin`, sessions]);
  if ((await made.exited) !== 0) {
    throw new Error("Cannot create the inspector writer fixture.");
  }
  const paths = new Map<string, string>();
  for (const sessionId of ["browser-first", "browser-chosen"]) {
    const path = `${sessions}/rollout-${stamp}-${sessionId}.jsonl`;
    paths.set(sessionId, path);
    await Bun.write(
      path,
      `${JSON.stringify({ type: "session_meta", timestamp: now, payload: { id: sessionId, cwd: folder, timestamp: now } })}\n`,
    );
  }
  const first = paths.get("browser-first");
  const chosen = paths.get("browser-chosen");
  if (first === undefined || chosen === undefined) {
    throw new Error("Missing inspector transcript fixture.");
  }
  await Bun.write(
    provider,
    // A Bun program, not a shell script: macOS withholds the environment of an Apple binary such as /bin/bash, and the
    // daemon finds a codex seat's session files from the CODEX_HOME in its environment. Each descriptor is closed once:
    // a second close throws EBADF, and on an Apple Silicon Mac it ended the program before it removed the sessions.
    `#!${process.execPath}
import { closeSync, openSync, rmSync } from "node:fs";
const first = openSync(${JSON.stringify(first)}, "a");
const chosen = openSync(${JSON.stringify(chosen)}, "a");
let isFirstOpen = true;
console.log("inspector-writer-ready");
for await (const line of console) {
  if (line === "drop-first") {
    closeSync(first);
    isFirstOpen = false;
    console.log("closed-first");
  }
  if (line === "drop-all") {
    if (isFirstOpen) closeSync(first);
    closeSync(chosen);
    rmSync(${JSON.stringify(first)}, { force: true });
    rmSync(${JSON.stringify(chosen)}, { force: true });
    console.log("removed-sessions");
  }
}
`,
  );
  if ((await Bun.spawn(["chmod", "700", provider]).exited) !== 0) {
    throw new Error("Cannot make the inspector fixture executable.");
  }
  return {
    declaration: {
      seat,
      provider,
      workDir: folder,
      extraArgs: ["--future-arity", "resume"],
      env: Object.fromEntries([["CODEX_HOME", home]]),
    },
    async remove(): Promise<void> {
      if ((await Bun.spawn(["rm", "-rf", folder]).exited) !== 0) {
        throw new Error("Cannot remove the inspector writer fixture.");
      }
    },
  };
}

export { callGateway, createInspectorWriter, type GatewayCall, gatewayFor };
